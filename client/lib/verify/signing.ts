/**
 * The same session key and signature the web page makes with WebCrypto (ECDSA P-256 / SHA-256,
 * r||s in base64), in plain JavaScript so it also runs in the background. No app imports, so it is testable.
 */
import { p256 } from "@noble/curves/nist";

const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const b64url = (bytes: Uint8Array) => b64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
const unhex = (s: string) => Uint8Array.from(s.match(/../g) ?? [], (h) => parseInt(h, 16));
const utf8 = (s: string) => Uint8Array.from(unescape(encodeURIComponent(s)), (c) => c.charCodeAt(0));

export function makeKey(randomBytes: (n: number) => Uint8Array) {
  let priv = randomBytes(32);
  while (!p256.utils.isValidPrivateKey(priv)) priv = randomBytes(32);
  const pub = p256.getPublicKey(priv, false); // 0x04 || x || y
  return { privateKey: hex(priv), publicKey: { kty: "EC", crv: "P-256", x: b64url(pub.slice(1, 33)), y: b64url(pub.slice(33, 65)) } };
}

export const signPayload = (privateKey: string, payload: string) =>
  b64(p256.sign(utf8(payload), unhex(privateKey), { prehash: true }).toCompactRawBytes());
