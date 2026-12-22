/** Emails the person their result when a Tap to Verify session ends. No locations go in the email. */
import { and, asc, eq, gt } from "drizzle-orm";
import { db } from "./db";
import { users, verifyPulses, verifySessions } from "@shared/schema";
import { queueEmail } from "./email";

export type EndReason = "stopped" | "ride_over" | "silent" | "replaced";

const DAILY_CAP = 10;
const RECENT_MS = 24 * 3_600_000; // sessions left over from long ago are closed quietly

/** Sign-in by phone or chat makes placeholder addresses; reserved test domains never receive mail. */
export function isRealEmail(email?: string | null): boolean {
  if (!email || !/^[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]+$/.test(email)) return false;
  return !/(@travony\.local|@telegram\.travony|\.local|\.test|\.invalid|\.example|@example\.(com|org|net))$/i.test(email);
}
export const emailTarget = (account?: string | null, typed?: string | null) =>
  isRealEmail(account) ? account! : isRealEmail(typed) ? typed! : null;
export const maskEmail = (e: string) => e.replace(/^(.)[^@]*/, "$1***");

type Mailer = (to: string, subject: string, html: string, text: string) => unknown;
let mailer: Mailer = queueEmail;
/** Tests replace the sender so nothing real is sent. */
export function setResultMailer(m: Mailer | null) { mailer = m ?? queueEmail; }

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export function localTime(d: Date, tzOffsetMin: number | null): string {
  const t = new Date(d.getTime() - (tzOffsetMin ?? 0) * 60_000);
  const two = (n: number) => String(n).padStart(2, "0");
  const east = -(tzOffsetMin ?? 0);
  const zone = tzOffsetMin == null || east === 0 ? "UTC"
    : `UTC${east > 0 ? "+" : "-"}${Math.floor(Math.abs(east) / 60)}${Math.abs(east) % 60 ? `:${two(Math.abs(east) % 60)}` : ""}`;
  return `${t.getUTCDate()} ${MONTHS[t.getUTCMonth()]} ${t.getUTCFullYear()}, ${two(t.getUTCHours())}:${two(t.getUTCMinutes())} (${zone})`;
}

const REASON_TEXT: Record<string, string> = {
  broken_chain: "a check before this one is missing",
  clock_wrong: "the phone clock is wrong",
  weak_gps: "GPS was too weak",
  no_motion_sensor: "no motion sensor reading",
  impossible_jump: "the position jumped faster than any car",
  moving_without_vibration: "the position moved but the phone was still",
};
const ENDED: Record<EndReason, string> = {
  stopped: "You stopped the checks.",
  ride_over: "Your ride ended.",
  silent: "Your phone stopped sending checks, so the session was closed.",
  replaced: "You started a new session.",
};

const siteUrl = () => {
  const domain = process.env.REPLIT_DOMAINS?.split(",")[0];
  return domain ? `https://${domain}` : process.env.APP_URL || `https://${process.env.REPLIT_DEV_DOMAIN ?? "noderoad.net"}`;
};

export async function sendResults(sessionId: string, reason: EndReason, now = Date.now()) {
  const [s] = await db.select().from(verifySessions).where(eq(verifySessions.id, sessionId));
  if (!s?.userId) return;
  const pulses = await db.select().from(verifyPulses).where(eq(verifyPulses.sessionId, s.id)).orderBy(asc(verifyPulses.seq));
  if (!pulses.length) return; // stopped before the first check: there is no result
  const last = pulses[pulses.length - 1];
  if (now - last.receivedAt.getTime() > RECENT_MS) return;

  const [u] = await db.select({ email: users.email }).from(users).where(eq(users.id, s.userId));
  const to = emailTarget(u?.email, s.notifyEmail);
  if (!to) return;
  const today = await db.select({ id: verifySessions.id }).from(verifySessions)
    .where(and(eq(verifySessions.userId, s.userId), gt(verifySessions.endedAt, new Date(now - RECENT_MS)), gt(verifySessions.lastSeq, 0)));
  if (today.length > DAILY_CAP) return;

  const passed = pulses.filter((p) => p.verified).length;
  const failed = [...new Set(pulses.flatMap((p) => (p.verified ? [] : ((p.reasons as string[] | null) ?? []))))];
  const subject = `Tap to Verify: ${passed} of ${pulses.length} ${pulses.length === 1 ? "check" : "checks"} passed`;
  const lines = [
    subject.replace("Tap to Verify: ", "") + ".",
    `Started: ${localTime(s.startedAt, s.tzOffsetMin)}`,
    `Last check: ${localTime(last.capturedAt, s.tzOffsetMin)}`,
    ENDED[reason],
    ...(failed.length ? [`Why some checks did not pass: ${failed.map((r) => REASON_TEXT[r] ?? r).join(", ")}.`] : []),
    pulses.length >= 2 ? `Proof ${s.publicId} is on the public record: ${siteUrl()}/ledger#movement` : "A public proof needs at least two checks, so none was saved.",
    "A passed check means your phone signed GPS and motion data that fits together. It cannot prove the location is real.",
  ];
  const text = lines.join("\n");
  const html = `<div style="font-family:system-ui,sans-serif;max-width:520px;color:#111"><h2 style="color:#00853b">Tap to Verify</h2>${lines
    .map((l) => `<p>${l.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</p>`).join("")}</div>`;
  mailer(to, subject, html, text);
}
