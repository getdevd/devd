import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { type NewSession, Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeSessionRunner } from "../../helpers/fake-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
const CARD = "A-1";
const ENG = "00000000-0000-4000-8000-000000000001";
const VER = "00000000-0000-4000-8000-000000000002";
const QUIET_PANE = ["", "─".repeat(40), "❯ ", "─".repeat(40)].join("\n");

/** A devd home with a one-machine config and a store: a gone Engineer, then a later verifier. */
function scanWorld(verifier: "ended" | "live") {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ claude_model: "claude-opus-5-5", machines: { hq: { slots: 4 } } }),
  );
  const opened = Store.open(join(home, ".devd", "devd.db"), new FakeClock(NOW - 3_600_000));
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const cwd = tempDir();
  const row = (id: string, name: string, startedAt: number): NewSession => ({
    session_id: id,
    name,
    role: "engineer",
    card_id: CARD,
    project: "p",
    machine: "hq",
    runtime: "fake",
    handle: id,
    cwd,
    status: "running",
    started_at: startedAt,
    ...(name.startsWith("ver:") ? { verifier: true } : {}),
  });
  store.insertSession(row(ENG, `eng:${CARD}`, 1_000));
  store.recordSessionExit(ENG, null);
  store.insertSession(row(VER, `ver:${CARD}`, 2_000));
  if (verifier === "ended") store.recordSessionExit(VER, "done");
  store.close();
  const runner = new FakeSessionRunner(async () => {
    throw new Error("a scan runs no devd call");
  });
  runner.statusOf.set(VER, ok("running"));
  runner.activityOf.set(VER, ok({ quiet_s: 0, tool_running: false }));
  runner.idleOf.set(VER, ok(null));
  runner.paneOf.set(VER, ok(QUIET_PANE));
  /** `devd scan --tl p --json` in this process on this home. */
  const scan = async () => {
    let out = "";
    let errText = "";
    const deps: CliDeps = {
      clock: new FakeClock(NOW),
      env: { HOME: home },
      cwd: "/nonexistent",
      out: (t) => {
        out += t;
      },
      err: (t) => {
        errText += t;
      },
      which: () => null,
      tracker: () => {
        throw new Error("no tracker");
      },
      reviewer: () => {
        throw new Error("no reviewer");
      },
      verifyResults: storedVerifyResults,
      runner: () => runner,
      git: gitRunner,
      codeHost: () => {
        throw new Error("no code host");
      },
      readStdin: async () => "",
    };
    const code = await main(["scan", "--tl", "p", "--json"], deps);
    return { code, out, err: errText };
  };
  return { home, scan };
}

const rowsOf = (out: string): { address: string; attention: string }[] => JSON.parse(out).rows;

describe("devd scan: a card's verifier next to its Engineer", () => {
  test("a gone Engineer keeps its row when an ended verifier started later", async () => {
    const res = await scanWorld("ended").scan();
    expect(res.code).toBe(0);
    expect(rowsOf(res.out).map((r) => [r.address, r.attention])).toEqual([["hq/eng:A-1", "gone"]]);
  });

  test("a live verifier gives its own row beside the Engineer row", async () => {
    const res = await scanWorld("live").scan();
    const rows = rowsOf(res.out);
    expect(rows.map((r) => r.address).sort()).toEqual(["hq/eng:A-1", "hq/ver:A-1"]);
    expect(rows.find((r) => r.address === "hq/eng:A-1")?.attention).toBe("gone");
  });
});
