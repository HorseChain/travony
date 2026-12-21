/**
 * Small helpers shared by the GMP-1 modules (trip kernel, federation API,
 * Merkle batches, zone compliance, Fare Guardian).
 */
import type { Request, Response, NextFunction } from "express";
import { createHash, createPublicKey, verify as edVerify } from "crypto";
import { storage } from "./storage";
import { canonicalJson, signCanonicalString, PLATFORM_PUBLIC_KEY_PEM } from "./agentGateway";

export { canonicalJson, signCanonicalString };

export function sha256Hex(input: string | Buffer): string {
  return createHash("sha256").update(input).digest("hex");
}

export const ZERO_HASH = "0".repeat(64);

/** Verify a base64 Ed25519 signature made by the platform key over `canonical`. */
export function verifyPlatformSignature(canonical: string, signatureB64: string): boolean {
  try {
    return edVerify(null, Buffer.from(canonical, "utf8"), createPublicKey(PLATFORM_PUBLIC_KEY_PEM), Buffer.from(signatureB64, "base64"));
  } catch {
    return false;
  }
}

export const did = {
  platform: () => "did:travony:platform",
  rider: (id: string) => `did:travony:rider:${id}`,
  driver: (id: string) => `did:travony:driver:${id}`,
  integrator: (keyId: string) => `did:travony:integrator:${keyId}`,
};

/** Admin-only guard: a signed-in session whose role is admin. */
export async function requireAdminSession(req: Request, res: Response, next: NextFunction) {
  try {
    const h = req.headers.authorization;
    if (!h?.startsWith("Bearer ")) return res.status(401).json({ message: "Authentication required" });
    const token = h.slice(7);
    const s = await storage.getSession(token);
    if (!s || new Date() > s.expiresAt) return res.status(401).json({ message: "Authentication required" });
    if (s.role !== "admin") return res.status(403).json({ message: "Admin access required" });
    (req as any).adminUserId = s.userId;
    next();
  } catch (e: any) {
    res.status(500).json({ message: e?.message || "Auth check failed" });
  }
}

/** Great-circle distance in kilometres. */
export function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}
