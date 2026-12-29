/**
 * A type-check fixture: never executed. `holdResume` takes a reason of the closed list; a plain
 * string must not compile, else tsc fails with TS2578 and the lint gate fails.
 */
import { holdResume } from "../../src/tick/hold-reason.ts";
import type { TickCtx } from "../../src/tick/pass.ts";

declare const ctx: TickCtx;
declare const text: string;

holdResume(ctx, undefined, "parked");
holdResume(ctx, undefined, "resume-refused", "the text of a refusal");
// @ts-expect-error a plain string is no hold reason
holdResume(ctx, undefined, text);
// @ts-expect-error a reason outside the closed list
holdResume(ctx, undefined, "the card is parked");
