/**
 * Post-quantum signing service (ML-DSA-65, NIST FIPS 204) with a versioned key
 * registry.
 *
 * - The signing key for a given key id is derived with HKDF from a master
 *   secret (PQC_MASTER_SECRET, falling back to SESSION_SECRET) and the key id,
 *   so rotating means choosing a new PQC_KEY_ID (for example
 *   `travony-pqc-2027-v2`). The private key is never stored or logged.
 * - Every public key ever used is kept in `pqc_keys` and published, so a
 *   receipt signed under an old key id stays verifiable after rotation.
 * - If a key id is already registered with a DIFFERENT public key (the master
 *   secret changed without a new key id), signing is disabled and an error is
 *   logged. A key id is never silently re-bound.
 */
import { createHash, hkdfSync } from "crypto";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { eq } from "drizzle-orm";
import { db } from "./db";
import { pqcKeys, type PqcKey } from "@shared/schema";

export const PQC_ALGORITHM = "ML-DSA-65";
export const DEFAULT_PQC_KEY_ID = "travony-pqc-2026-v1";

const KEY_ID_RE = /^[a-z0-9][a-z0-9._-]{2,62}$/;

/** SHA-3-256 of a UTF-8 string, lowercase hex. */
export function sha3Hex(input: string): string {
  return createHash("sha3-256").update(input, "utf8").digest("hex");
}

export function hexToBytes(hex: string): Uint8Array {
  return new Uint8Array(Buffer.from(hex, "hex"));
}

function masterSecret(): string {
  const secret = process.env.PQC_MASTER_SECRET || process.env.SESSION_SECRET;
  if (!secret) {
    if (process.env.NODE_ENV === "production") {
      throw new Error("PQC_MASTER_SECRET (or SESSION_SECRET) is required to derive the ML-DSA-65 signing key");
    }
    return "dev-only-pqc-master";
  }
  return secret;
}

export function deriveSeed(keyId: string, master: string = masterSecret()): Uint8Array {
  const okm = hkdfSync("sha256", Buffer.from(master, "utf8"), Buffer.from("travony-pqc-v1", "utf8"), Buffer.from(`ml-dsa-65:${keyId}`, "utf8"), 32);
  return new Uint8Array(okm);
}

export interface PqcSigner {
  keyId: string;
  publicKeyB64: string;
  sign(digestHex: string): string; // base64 signature over the raw 32-byte digest
}

export function createSigner(keyId: string, master?: string): PqcSigner {
  if (!KEY_ID_RE.test(keyId)) throw new Error(`Invalid PQC key id: ${keyId}`);
  const { secretKey, publicKey } = ml_dsa65.keygen(deriveSeed(keyId, master));
  return {
    keyId,
    publicKeyB64: Buffer.from(publicKey).toString("base64"),
    sign(digestHex: string) {
      if (!/^[0-9a-f]{64}$/.test(digestHex)) throw new Error("digest must be 64 hex chars (SHA3-256)");
      return Buffer.from(ml_dsa65.sign(hexToBytes(digestHex), secretKey)).toString("base64");
    },
  };
}

/** Verify a base64 ML-DSA-65 signature over a SHA3-256 digest with a base64 public key. */
export function verifyWithPublicKey(publicKeyB64: string, digestHex: string, signatureB64: string): boolean {
  try {
    if (!/^[0-9a-f]{64}$/.test(digestHex)) return false;
    return ml_dsa65.verify(
      new Uint8Array(Buffer.from(signatureB64, "base64")),
      hexToBytes(digestHex),
      new Uint8Array(Buffer.from(publicKeyB64, "base64")),
    );
  } catch {
    return false;
  }
}

// --------------------------------------------------------------------------
// Registry
// --------------------------------------------------------------------------

let activeSigner: PqcSigner | null = null;
let initError: string | null = null;
let keyCache: { at: number; keys: PqcKey[] } | null = null;
const KEY_CACHE_MS = 30_000;

export function pqcReady(): boolean {
  return activeSigner !== null;
}
export function pqcInitError(): string | null {
  return initError;
}

/** Register the configured key (idempotent) and self-test it. Safe to call repeatedly. */
export async function initPqc(): Promise<void> {
  try {
    const keyId = process.env.PQC_KEY_ID || DEFAULT_PQC_KEY_ID;
    const signer = createSigner(keyId);

    await db.insert(pqcKeys).values({ keyId, algorithm: PQC_ALGORITHM, publicKey: signer.publicKeyB64, status: "active" }).onConflictDoNothing();
    const [row] = await db.select().from(pqcKeys).where(eq(pqcKeys.keyId, keyId)).limit(1);
    if (!row || row.publicKey !== signer.publicKeyB64) {
      throw new Error(`PQC key id '${keyId}' is already registered with a different public key. Pick a new PQC_KEY_ID instead of changing the master secret.`);
    }
    if (row.status !== "active") {
      throw new Error(`PQC key id '${keyId}' was retired and cannot sign again. Pick a new PQC_KEY_ID.`);
    }

    // Anything else still marked active becomes retired (still published).
    const all = await db.select().from(pqcKeys);
    for (const k of all) {
      if (k.keyId !== keyId && k.status === "active") {
        await db.update(pqcKeys).set({ status: "retired", retiredAt: new Date() }).where(eq(pqcKeys.keyId, k.keyId));
      }
    }

    // Self-test: sign + verify a random digest before accepting the signer.
    const probe = sha3Hex(`selftest:${Date.now()}`);
    if (!verifyWithPublicKey(signer.publicKeyB64, probe, signer.sign(probe))) {
      throw new Error("ML-DSA-65 self-test failed");
    }

    activeSigner = signer;
    initError = null;
    keyCache = null;
    console.log(`[PQC] ML-DSA-65 signer ready (key id ${keyId})`);
  } catch (err: any) {
    activeSigner = null;
    initError = err?.message || String(err);
    console.error("[PQC] signer unavailable:", initError);
  }
}

export function getActiveSigner(): PqcSigner {
  if (!activeSigner) throw new Error(`ML-DSA-65 signer unavailable${initError ? `: ${initError}` : ""}`);
  return activeSigner;
}

export async function listPqcKeys(): Promise<PqcKey[]> {
  if (keyCache && Date.now() - keyCache.at < KEY_CACHE_MS) return keyCache.keys;
  const keys = await db.select().from(pqcKeys);
  keys.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  keyCache = { at: Date.now(), keys };
  return keys;
}

export async function verifyWithRegistry(keyId: string, digestHex: string, signatureB64: string): Promise<{ keyKnown: boolean; valid: boolean }> {
  const keys = await listPqcKeys();
  let key = keys.find((k) => k.keyId === keyId);
  if (!key) {
    // Cache may predate a rotation — one fresh read before declaring unknown.
    keyCache = null;
    key = (await listPqcKeys()).find((k) => k.keyId === keyId);
  }
  if (!key) return { keyKnown: false, valid: false };
  return { keyKnown: true, valid: verifyWithPublicKey(key.publicKey, digestHex, signatureB64) };
}
