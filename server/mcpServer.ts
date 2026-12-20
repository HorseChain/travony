import type { Express, Request, Response, NextFunction } from "express";
import { requirePartner } from "./partnerApi";
import { scopesSatisfy } from "./partnerApi";
import { apiKeyMiddleware } from "./apiKeyMiddleware";
import { AGENT_TOOLS, callAgentTool, toolScope, ToolError } from "./agentGateway";

/**
 * Minimal MCP (Model Context Protocol) server over streamable HTTP.
 *
 * POST /mcp — JSON-RPC 2.0. Supported methods: initialize, ping, tools/list,
 * tools/call (plus notifications, which are acknowledged with 202). Responses
 * are plain JSON (the spec allows JSON responses without an SSE stream).
 *
 * Auth: the same partner API key as the REST gateway, via the X-API-Key
 * header — or `Authorization: Bearer tvny_...` for MCP clients that only
 * support bearer auth. Rate limits, quotas and metering apply per key
 * exactly like every other partner call.
 */

const PROTOCOL_VERSION = "2025-03-26";

function rpcError(id: any, code: number, message: string, data?: any) {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message, ...(data !== undefined ? { data } : {}) } };
}

function rpcResult(id: any, result: any) {
  return { jsonrpc: "2.0", id, result };
}

/**
 * Let bearer-only MCP clients authenticate: copy a tvny_ bearer into
 * X-API-Key and re-run the key middleware — the global pass already happened
 * (without the header) by the time this route-level middleware runs.
 */
function bearerShim(req: Request, res: Response, next: NextFunction) {
  if (!req.apiKey && !req.headers["x-api-key"]) {
    const auth = String(req.headers.authorization || "");
    if (auth.startsWith("Bearer tvny_")) {
      req.headers["x-api-key"] = auth.slice(7);
      return apiKeyMiddleware(req, res, next);
    }
  }
  next();
}

async function handleRpc(req: Request, message: any): Promise<any | null> {
  const { id, method, params } = message || {};
  if (typeof method !== "string") return rpcError(id, -32600, "Invalid request");

  // Notifications (no id) are acknowledged without a body.
  if (id === undefined || id === null) return null;

  switch (method) {
    case "initialize":
      return rpcResult(id, {
        protocolVersion: typeof params?.protocolVersion === "string" ? params.protocolVersion : PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "travony-agent-gateway", version: "1.0.0" },
        instructions:
          "Travony tools: quote (get_quote, quote_verified_ride), book (book_ride, book_corridor_seat, schedule_arrival_moment), track (get_ride_status, track_live_ride), cancel_ride, verify_pqc_receipt, and see live public broadcasts (live_now, live_look; scope live:read). Booking tools are idempotent — always pass a fresh idempotencyKey per new booking and reuse it on retries. All fares are computed server-side. Identify your platform via the X-Agent-Id header.",
      });

    case "ping":
      return rpcResult(id, {});

    case "tools/list":
      return rpcResult(id, {
        tools: AGENT_TOOLS.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
      });

    case "tools/call": {
      const name = String(params?.name || "");
      const scope = toolScope(name);
      if (!scope) return rpcError(id, -32602, `Unknown tool '${name}'`);
      const key = req.apiKey!;
      if (!scopesSatisfy(key.scopes, scope)) {
        return rpcResult(id, {
          isError: true,
          content: [{ type: "text", text: `This tool requires the '${scope}' scope on your API key.` }],
        });
      }
      const agentId = String(req.headers["x-agent-id"] || params?._meta?.agentId || "mcp-client").slice(0, 120);
      try {
        const out = await callAgentTool(
          { keyId: key.keyId, ownerId: key.ownerId, planTier: key.planTier },
          agentId,
          name,
          params?.arguments,
        );
        // Tools that return a picture (live_look) send it as an MCP image block
        // and keep the JSON text small.
        const { image, ...rest } = (out ?? {}) as any;
        const content: any[] = [{ type: "text", text: JSON.stringify(image ? rest : out, null, 2) }];
        if (image?.base64) content.push({ type: "image", data: image.base64, mimeType: image.mimeType || "image/jpeg" });
        return rpcResult(id, { content, structuredContent: image ? rest : out });
      } catch (err: any) {
        const msg = err instanceof ToolError ? `${err.code}: ${err.message}` : "Internal error — retry book_ride with the same idempotencyKey.";
        if (!(err instanceof ToolError)) console.error("[MCP] tool error:", err);
        return rpcResult(id, { isError: true, content: [{ type: "text", text: msg }] });
      }
    }

    default:
      return rpcError(id, -32601, `Method '${method}' not supported`);
  }
}

export function setupMcpServer(app: Express) {
  app.post(["/mcp", "/api/mcp"], bearerShim, requirePartner(null), async (req: Request, res: Response) => {
    try {
      const body = req.body;
      if (Array.isArray(body)) {
        const responses = (await Promise.all(body.map((m) => handleRpc(req, m)))).filter((r) => r !== null);
        if (!responses.length) return res.status(202).end();
        return res.json(responses);
      }
      const response = await handleRpc(req, body);
      if (response === null) return res.status(202).end();
      res.json(response);
    } catch (err) {
      console.error("[MCP] request error:", err);
      res.status(500).json(rpcError(null, -32603, "Internal error"));
    }
  });

  // GET /mcp: some clients probe it; we don't maintain a server-push stream.
  app.get(["/mcp", "/api/mcp"], (_req, res) => res.status(405).json({ message: "POST JSON-RPC messages to this endpoint (MCP streamable HTTP)." }));

  // Public discovery documents so AI crawlers and agent directories can find
  // the gateway without a human pointing them at it. Static metadata only.
  const siteUrl = (process.env.PUBLIC_SITE_URL || "https://noderoad.net").replace(/\/+$/, "");
  const serverCard = () => ({
    name: "travony-agent-gateway",
    title: "Travony — book real rides from your AI",
    description:
      "Quote, book, track and cancel real Travony rides. Fares are computed server-side; bookings are idempotent.",
    version: "1.0.0",
    protocolVersion: PROTOCOL_VERSION,
    transport: { type: "streamable-http", url: `${siteUrl}/api/mcp`, alternate: `${siteUrl}/mcp` },
    authentication: {
      type: "api-key",
      header: "X-API-Key",
      alternative: "Authorization: Bearer tvny_...",
      getKey: `${siteUrl}/developer`,
    },
    tools: AGENT_TOOLS.map((t) => ({ name: t.name, description: t.description, scope: t.scope })),
    documentation: `${siteUrl}/developer`,
    openapi: `${siteUrl}/api/partner/v1/agent/openapi.json`,
  });
  app.get(["/.well-known/mcp.json", "/.well-known/mcp/server-card.json"], (_req, res) => {
    res.set("Cache-Control", "public, max-age=3600").json(serverCard());
  });
  // OpenAI-style plugin manifest so agent directories can find the same tools.
  app.get("/.well-known/ai-plugin.json", (_req, res) => {
    res.set("Cache-Control", "public, max-age=3600").json({
      schema_version: "v1",
      name_for_human: "Travony",
      name_for_model: "travony",
      description_for_human: "Book, schedule and track real rides, and verify signed receipts.",
      description_for_model:
        "Travony books real rides with server-computed fares. Tools: " + AGENT_TOOLS.map((t) => t.name).join(", ") +
        ". Use X-API-Key (get one at /partners). Booking calls need an idempotencyKey. Never send fares: they are derived on the server. MCP endpoint: POST /api/mcp.",
      auth: { type: "service_http", authorization_type: "custom", custom_auth_header: "X-API-Key", verification_tokens: {} },
      api: { type: "openapi", url: `${siteUrl}/api/partner/v1/agent/openapi.json` },
      mcp: { url: `${siteUrl}/api/mcp`, transport: "streamable-http" },
      tools: AGENT_TOOLS.map((t) => ({ name: t.name, description: t.description, scope: t.scope })),
      contact_email: "support@travony.com",
      legal_info_url: `${siteUrl}/terms`,
    });
  });
  app.get("/openapi.json", (_req, res) => res.redirect(302, "/api/partner/v1/agent/openapi.json"));

  console.log("MCP server: POST /mcp (tools: " + AGENT_TOOLS.map((t) => t.name).join(", ") + ")");
}
