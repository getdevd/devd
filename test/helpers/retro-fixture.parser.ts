import type { MeasureInput, TopSession } from "../../src/metrics/retro-measures.ts";
import raw from "../fixtures/retro/day.json";

/** The week of `test/fixtures/retro/day.json`: its input, and the numbers worked out by hand. */
export type RetroFixture = {
  readonly end: number;
  readonly days: number;
  readonly input: MeasureInput;
  /** The 7-day value of each measure, by group. */
  readonly expected: Readonly<Record<string, Readonly<Record<string, number | null>>>>;
  /** The 7 daily values of each measure. */
  readonly daily: Readonly<Record<string, readonly (number | null)[]>>;
  readonly top_sessions: {
    readonly value: readonly TopSession[];
    readonly daily: readonly (readonly TopSession[] | null)[];
  };
};

export const fixture = raw as unknown as RetroFixture;
