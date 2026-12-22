import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

test("the service worker never serves API or write requests from cache", () => {
  const handlers: Record<string, (event: any) => void> = {};
  const self = {
    location: { origin: "https://example.test" },
    addEventListener: (name: string, handler: (event: any) => void) => {
      handlers[name] = handler;
    },
  };
  const script = readFileSync("server/public/sw.js", "utf8");
  runInNewContext(script, { self, URL });
  assert.match(script, /CACHE_NAME\s*=\s*['"]travony-v4['"]/);

  for (const [url, method] of [
    ["https://example.test/api/auth/me", "GET"],
    ["https://example.test/api/rides", "GET"],
    ["https://example.test/api/rides", "POST"],
    ["https://other.test/api/auth/me", "GET"],
  ]) {
    let intercepted = false;
    handlers.fetch({
      request: { url, method },
      respondWith: () => { intercepted = true; },
    });
    assert.equal(intercepted, false, `${method} ${url} must not be cached`);
  }
});

test("website ride confirmation derives the rider from the session", () => {
  const html = readFileSync("server/templates/chat-home.html", "utf8");
  const booking = html.slice(html.indexOf("function bookingCard("), html.indexOf("var STATUS ="));
  assert.match(booking, /delete payload\.customerId/);
  assert.doesNotMatch(booking, /customerId:\s*me\.id/);
  assert.match(booking, /api\("\/api\/rides",\s*\{\s*method:\s*"POST",\s*body:\s*JSON\.stringify\(payload\)/);
});
