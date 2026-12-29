/** The route table in code: each kind has one class, each class one handler. */
import { describe, expect, test } from "bun:test";
import { MESSAGE_KINDS } from "../../../src/core/message-kinds.ts";
import {
  CLASS_HANDLER,
  type ClassedKind,
  isSessionKind,
  KIND_CLASS,
  MESSAGE_CLASSES,
  type MessageClass,
} from "../../../src/core/message-routes.ts";

/** Every kind that has a class: all but the session kinds. */
const CLASSED: readonly ClassedKind[] = MESSAGE_KINDS.filter(
  (k): k is ClassedKind => !isSessionKind(k),
);

const EM_KINDS: readonly ClassedKind[] = [
  "digest-due",
  "owner-reminder",
  "page-publish",
  "owner-decisions-open",
  "owner-push-backlog",
  "blocker-em",
];
const RECORDS: readonly ClassedKind[] = [
  "engineer-ended-done",
  "engineer-ended-other",
  "engineer-started",
  "card-landed",
  "card-done-notice",
  "card-stale-in-progress",
  "config-recorded",
];

describe("the route table", () => {
  test("every kind has one class; six classes; the em and record kinds are the listed ones", () => {
    expect(Object.keys(CLASS_HANDLER)).toHaveLength(6);
    expect([...MESSAGE_CLASSES].map(String).sort()).toEqual(Object.keys(CLASS_HANDLER).sort());
    for (const kind of CLASSED) expect(MESSAGE_CLASSES).toContain(KIND_CLASS[kind]);
    expect(Object.keys(KIND_CLASS).sort()).toEqual([...CLASSED].sort());
    const handled = (h: string) => CLASSED.filter((k) => CLASS_HANDLER[KIND_CLASS[k]] === h).sort();
    expect(handled("em")).toEqual([...EM_KINDS].sort());
    expect(handled("none")).toEqual([...RECORDS].sort());
  });

  test("the kinds sent to em before the table have the class that keeps their route", () => {
    const expected: [ClassedKind, MessageClass][] = [
      ["digest-due", "digest"],
      ["owner-decisions-open", "owner-decision"],
      ["config-changed", "machine-fix"],
      ["engineer-ended-blocked", "machine-fix"],
      ["engineer-ended-done", "record"],
      ["engineer-ended-other", "record"],
      ["ready-low", "machine-fix"],
      ["card-landed", "record"],
    ];
    for (const [kind, cls] of expected) expect(KIND_CLASS[kind]).toBe(cls);
  });
});
