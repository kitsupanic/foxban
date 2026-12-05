// Types for seed.mjs, which runs under plain Node, for the specs that import it (apps/web/test/seed-messages.spec.ts).
import type { SampleBoard } from "../packages/shared/src/sample-board.ts";

export declare const REALTIME_PROTOCOL_VERSION: string;
export declare function seedMessages(sample: SampleBoard, options: { userId: string; now: number; newId: () => string }): Record<string, unknown>[];
