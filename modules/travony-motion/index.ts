import { requireOptionalNativeModule } from "expo";

export interface MotionReading { running: boolean; variance: number | null; peak: number | null }
interface TravonyMotion {
  start(maxMs: number): boolean;
  stop(): void;
  read(): MotionReading;
}

/** Null on iPhone, the web and app versions built before this module existed. */
export default requireOptionalNativeModule<TravonyMotion>("TravonyMotion");
