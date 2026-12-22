export interface Sample {
  lat: number; lng: number; speedKmh: number | null; heading: number | null; accuracyM: number | null;
  accelVar: number | null; accelPeak: number | null;
}
export interface PulseResult {
  sessionId: string; seq: number; verified: boolean; reasons: string[]; sentLater: boolean; at: number;
  verifiedCount: number; unverifiedCount: number; ride: { linked: boolean; over: boolean }; path: [number, number][] | null;
}
export interface Proof {
  proofId: string; role: string; rideCompleted: boolean; merkleRoot: string; checks: number; checksVerified: number; startedAt: string; endedAt: string;
}
export type ToWorker =
  | { type: "init" }
  | { type: "start"; token: string }
  | { type: "sample"; sample: Sample | null }
  | { type: "stop"; token: string }
  | { type: "wake" };
export type FromWorker =
  | { type: "session"; sessionId: string; publicId: string; role: string; rideLinked: boolean }
  | { type: "need-sample" }
  | { type: "next"; at: number; intervalMs: number }
  | { type: "queued"; count: number }
  | { type: "result"; result: PulseResult }
  | { type: "stopped"; sessionId: string; proof: Proof | null }
  | { type: "error"; message: string; fatal: boolean };

export const REASONS: Record<string, string> = {
  broken_chain: "a check before this one is missing",
  clock_wrong: "the phone clock is wrong",
  weak_gps: "GPS is too weak",
  no_motion_sensor: "no motion sensor reading",
  impossible_jump: "the position jumped faster than any car",
  moving_without_vibration: "the position moves but the phone is still",
};
