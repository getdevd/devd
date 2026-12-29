import { describe, expect, test } from "bun:test";
import type { Attention, ScanFacts } from "../../../src/sessions/attention.ts";

async function attentionOf(
  f: ScanFacts,
): Promise<{ attention: Attention; error: string | null } | undefined> {
  const mod = await import("../../../src/sessions/attention.ts").catch(() => null);
  expect(mod?.attentionOf).toBeDefined();
  return mod?.attentionOf(f, []);
}

const R = "─".repeat(40);
const EMPTY = ["", R, "❯ ", R].join("\n");
const DIALOG = [
  "Quick safety check",
  "❯ 1. Yes, proceed",
  "  2. No, exit",
  "Enter to confirm · Esc to cancel",
].join("\n");
const LIVE: ScanFacts = {
  store_status: "running",
  exit_reason: null,
  status: { ok: true, value: "running" },
  activity: { ok: true, value: { quiet_s: 0, tool_running: false } },
  idle: { ok: true, value: null },
  pane: { ok: true, text: EMPTY },
  unread_count: 0,
};
const NONE: Pick<ScanFacts, "status" | "activity" | "idle" | "pane"> = {
  status: null,
  activity: null,
  idle: null,
  pane: null,
};
const e = (error: string): { ok: false; error: string } => ({ ok: false, error });
const paneErr = (error: string, gone: boolean): { ok: false; error: string; gone: boolean } => ({
  ok: false,
  error,
  gone,
});
const idle = (n: number | null): { ok: true; value: number | null } => ({ ok: true, value: n });
const act = (tool_running: boolean | null, quiet_s = 0): NonNullable<ScanFacts["activity"]> => ({
  ok: true,
  value: { quiet_s, tool_running },
});
const STOPPED: { ok: true; value: "stopped" } = { ok: true, value: "stopped" };
const pane = (text: string): { ok: true; text: string } => ({ ok: true, text });

type Row = [string, Partial<ScanFacts>, Attention, string | null];
const rows: Row[] = [
  ["live", {}, "ok", null],
  ["waiting-in-hook", { store_status: "waiting-in-hook" }, "ok", null],
  ["status error", { status: e("e1"), unread_count: 1 }, "unreachable", "e1"],
  ["status and activity error", { status: e("e1"), activity: e("e2") }, "unreachable", "e1"],
  ["stopped", { status: STOPPED, unread_count: 1 }, "gone", null],
  ["activity error", { activity: e("e2") }, "unreachable", "e2"],
  ["idle error", { idle: e("e3") }, "unreachable", "e3"],
  ["pane error", { pane: paneErr("e4", false) }, "unreachable", "e4"],
  ["pane gone", { pane: paneErr("e5", true), unread_count: 1 }, "gone", null],
  // precedence
  [
    "gone row ignores reads",
    { store_status: "gone", status: e("e1"), pane: pane(DIALOG) },
    "gone",
    null,
  ],
  [
    "blocked ignores reads",
    { store_status: "gone", exit_reason: "blocked", activity: e("e2") },
    "blocked",
    null,
  ],
  ["live with blocked reason", { exit_reason: "blocked" }, "ok", null],
  ["stopped beats dialog", { status: STOPPED, pane: pane(DIALOG) }, "gone", null],
  ["status error beats dialog", { status: e("e1"), pane: pane(DIALOG) }, "unreachable", "e1"],
  ["activity before idle", { activity: e("e2"), idle: e("e3") }, "unreachable", "e2"],
  ["idle before pane", { idle: e("e3"), pane: paneErr("e4", false) }, "unreachable", "e3"],
  ["idle before gone pane", { idle: e("e3"), pane: paneErr("e5", true) }, "unreachable", "e3"],
  ["status before gone pane", { status: e("e1"), pane: paneErr("e5", true) }, "unreachable", "e1"],
  ["unread status, activity error", { status: null, activity: e("e2") }, "unreachable", "e2"],
  ["null idle, pane error", { idle: null, pane: paneErr("e4", false) }, "unreachable", "e4"],
  ["null status, dialog", { status: null, pane: pane(DIALOG) }, "waiting-input", null],
  ["stopped beats activity error", { status: STOPPED, activity: e("e2") }, "gone", null],
  ["stopped beats idle error", { status: STOPPED, idle: e("e3") }, "gone", null],
  ["stopped beats pane error", { status: STOPPED, pane: paneErr("e4", false) }, "gone", null],
  [
    "activity error beats gone pane",
    { activity: e("e2"), pane: paneErr("e5", true) },
    "unreachable",
    "e2",
  ],
  ["null pane, unread", { pane: null, unread_count: 1 }, "unread", null],
  ["null pane, idle", { pane: null, idle: idle(400) }, "quiet", null],
  ["null activity, idle error", { activity: null, idle: e("e3") }, "unreachable", "e3"],
  [
    "gone done, unread",
    { store_status: "gone", exit_reason: "done", unread_count: 1 },
    "gone",
    null,
  ],
  ["gone done, idle", { store_status: "gone", exit_reason: "done", idle: idle(400) }, "gone", null],
  ["gone null, idle error", { store_status: "gone", idle: e("e3") }, "gone", null],
  ["gone null, pane error", { store_status: "gone", pane: paneErr("e4", false) }, "gone", null],
  ["other pane", { pane: pane(["", R, "❯ x", R].join("\n")) }, "ok", null],
  [
    "other pane, unread",
    { pane: pane(["", R, "❯ x", R].join("\n")), unread_count: 1 },
    "unread",
    null,
  ],
  [
    "other pane, idle",
    { pane: pane(["", R, "❯ x", R].join("\n")), idle: idle(400) },
    "quiet",
    null,
  ],
  ["negative unread", { unread_count: -1 }, "ok", null],
  ["negative quiet_s", { idle: idle(400), activity: act(false, -1) }, "quiet", null],
  ["idle 299, big quiet_s", { idle: idle(299), activity: act(false, 999) }, "ok", null],
  ["error before idle", { activity: e("e2"), idle: idle(400) }, "unreachable", "e2"],
  ["error before dialog", { idle: e("e3"), pane: pane(DIALOG) }, "unreachable", "e3"],
  ["error before unread", { pane: paneErr("e4", false), unread_count: 1 }, "unreachable", "e4"],
  // step 3 to 6
  ["dialog", { pane: pane(DIALOG) }, "waiting-input", null],
  ["dialog, unread", { pane: pane(DIALOG), unread_count: 1 }, "waiting-input", null],
  ["dialog, idle", { pane: pane(DIALOG), idle: idle(400) }, "waiting-input", null],
  ["unread", { unread_count: 1 }, "unread", null],
  ["unread, idle", { unread_count: 1, idle: idle(400) }, "unread", null],
  ["idle 400", { idle: idle(400) }, "quiet", null],
  ["idle 300", { idle: idle(300) }, "quiet", null],
  ["idle 299", { idle: idle(299) }, "ok", null],
  ["tool running", { idle: idle(400), activity: act(true) }, "ok", null],
  ["tool unknown", { idle: idle(400), activity: act(null) }, "quiet", null],
  ["no activity", { idle: idle(400), activity: null }, "ok", null],
  ["NaN idle", { idle: idle(Number.NaN) }, "ok", null],
  ["null idle", { idle: idle(null) }, "ok", null],
];

describe("attentionOf table", () => {
  for (const [name, patch, attention, error] of rows) {
    test(name, async () =>
      expect(await attentionOf({ ...LIVE, ...patch })).toEqual({ attention, error }),
    );
  }
  test("every read null", async () =>
    expect(await attentionOf({ ...LIVE, ...NONE })).toEqual({ attention: "ok", error: null }));
});

describe("attentionOf by row state", () => {
  const NOT_BLOCKED: ScanFacts["exit_reason"][] = [null, "done", "stop", "wall-time"];
  for (const reason of NOT_BLOCKED) {
    test(`gone, ${reason}`, async () => {
      expect(
        await attentionOf({ ...LIVE, ...NONE, store_status: "gone", exit_reason: reason }),
      ).toEqual({
        attention: "gone",
        error: null,
      });
      expect(
        await attentionOf({ ...LIVE, store_status: "gone", exit_reason: reason, status: STOPPED }),
      ).toEqual({
        attention: "gone",
        error: null,
      });
    });
  }
  test("gone blocked", async () => {
    const base: ScanFacts = { ...LIVE, store_status: "gone", exit_reason: "blocked" };
    const want: { attention: Attention; error: string | null } = {
      attention: "blocked",
      error: null,
    };
    expect(await attentionOf({ ...base, ...NONE, unread_count: 2 })).toEqual(want);
    expect(await attentionOf({ ...base, status: STOPPED })).toEqual(want);
  });
  const STORES: ScanFacts["store_status"][] = ["running", "waiting-in-hook"];
  const REASONS: ScanFacts["exit_reason"][] = ["done", "stop", "wall-time", "blocked"];
  for (const store_status of STORES) {
    for (const exit_reason of REASONS) {
      test(`live ${store_status} with ${exit_reason}`, async () => {
        const base: ScanFacts = { ...LIVE, store_status, exit_reason };
        expect(await attentionOf(base)).toEqual({ attention: "ok", error: null });
        expect(await attentionOf({ ...base, status: STOPPED })).toEqual({
          attention: "gone",
          error: null,
        });
        expect(await attentionOf({ ...base, activity: e("e2") })).toEqual({
          attention: "unreachable",
          error: "e2",
        });
      });
    }
  }
  test("order", async () => {
    const mod = await import("../../../src/sessions/attention.ts").catch(() => null);
    expect(mod?.ATTENTION_ORDER).toBeDefined();
    expect([...(mod?.ATTENTION_ORDER ?? [])]).toEqual([
      "unreachable",
      "not-read",
      "gone",
      "blocked",
      "usage-limit",
      "waiting-input",
      "unread",
      "quiet",
      "ok",
    ]);
  });
});
