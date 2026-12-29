import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { err, ok } from "../../../src/core/result.ts";
import type { SessionError } from "../../../src/sessions/runner.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { type RigRow, scanRig } from "../../helpers/scan-rig.ts";

const boom = (kind: "status-failed" | "idle-failed" | "pane-failed", gone?: true): SessionError =>
  kind === "pane-failed"
    ? { kind, detail: `${kind} boom`, ...(gone === true ? { gone } : {}) }
    : { kind, detail: `${kind} boom` };
const DIALOG = "Quick safety check\n❯ 1. Yes\nEnter to confirm · Esc to cancel";

/** Every stop point of the reads of one live row, and a gone row, on one machine. */
function stopPoints(machine: "hq" | "vm", prefix: string): RigRow[] {
  return [
    { card: `${prefix}-01`, machine, status: err(boom("status-failed")) },
    { card: `${prefix}-02`, machine, status: ok("stopped") },
    { card: `${prefix}-03`, machine, status: ok("no-pane") },
    { card: `${prefix}-04`, machine, activity: err(boom("idle-failed")) },
    {
      card: `${prefix}-05`,
      machine,
      activity: ok({ quiet_s: 7, tool_running: true }),
      idle: err(boom("idle-failed")),
    },
    { card: `${prefix}-06`, machine, idle: ok(12), pane: err(boom("pane-failed")) },
    { card: `${prefix}-07`, machine, idle: ok(13), pane: err(boom("pane-failed", true)) },
    {
      card: `${prefix}-08`,
      machine,
      activity: ok({ quiet_s: 380, tool_running: false }),
      idle: ok(400),
      unread: true,
    },
    {
      card: `${prefix}-09`,
      machine,
      activity: ok({ quiet_s: 2, tool_running: null }),
      idle: ok(5),
      pane: ok(DIALOG),
    },
    { card: `${prefix}-10`, machine, gone: true },
  ];
}

/**
 * The scan's JSON for these rows, written by the per-read scan before the reads of a machine
 * became one call. The batched reads must give the same rows, byte for byte.
 */
const BEFORE = join(REPO_ROOT, "test", "fixtures", "scan-parity.json");

describe("devd scan: the same rows as the per-read scan", () => {
  test("every stop point on HQ and on a worker", async () => {
    const rig = scanRig([...stopPoints("hq", "H"), ...stopPoints("vm", "V")]);
    const r = await rig.scan();
    expect(r.code).toBe(0);
    expect(r.err).toBe("");
    // The fixture is kept formatted; one line of compact JSON is what the scan printed.
    expect(r.out).toBe(`${JSON.stringify(JSON.parse(readFileSync(BEFORE, "utf8")))}\n`);
  });
});
