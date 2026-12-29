/** The `em is down` and closeout flag texts: exact strings, and the paths that send them. */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { openSessionDeps } from "../../../src/cli/sessions.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { SessionRunner } from "../../../src/sessions/runner.ts";
import { escalate, noticeText } from "../../../src/tick/escalate.ts";
import { closeoutHandoff } from "../../../src/tick/finish.ts";
import { type FlagWritten, newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { TICK_NOTICE_FORMS } from "../../../src/tick/rules.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** Loaded inside a test, so a base without the module fails by assertion, not by a load error. */
const loadLines = () => import("../../../src/tick/lines.ts").catch(() => null);
const loadRules = () => import("../../../src/tick/rules.ts");

const restores: (() => void)[] = [];
afterEach(() => {
  for (const r of restores.splice(0).reverse()) r();
});

const DOWN = "em is down";
const CLOSEOUT =
  "MOX-9 landed with no closeout; post it with devd card comment MOX-9 '<text>' --closeout --project p";

const never = () => {
  throw new Error("never reached");
};

/** A runner that is never used: the paths here read the store only. */
class IdleRunner implements SessionRunner {
  pane = never;
  activity = never;
  start = never;
  resume = never;
  stop = never;
  status = never;
  usage = never;
  buckets = never;
  idle = never;
  machineSessions = never;
  outsideWork = never;
  detach = never;
  once = never;
  sendKeys = never;
}

/** A tick ctx on a fresh store, for a project `p` whose connection is `c`. */
function rig(clock: FakeClock): TickCtx {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  const configPath = join(home, ".devd", "config.json");
  writeFileSync(
    configPath,
    JSON.stringify({
      claude_model: "claude-opus-5-5",
      machines: { hq: { slots: 4 } },
      connections: {
        c: {
          kind: "linear",
          workspace: "w",
          team: "A",
          api_key_env: "K",
          states: {
            ready: "Todo",
            in_progress: "In Progress",
            in_review: "In Review",
            done: "Done",
          },
        },
      },
      projects: { p: { repo: "/repo/p", connection: "c" } },
    }),
  );
  const loaded = loadConfig(configPath);
  if (!loaded.ok) throw new Error("config refused");
  const deps: CliDeps = {
    clock,
    env: { HOME: home },
    cwd: "/nonexistent",
    out: () => {},
    err: () => {},
    which: () => null,
    tracker: never,
    reviewer: never,
    verifyResults: storedVerifyResults,
    runner: () => new IdleRunner(),
    git: gitRunner,
    codeHost: never,
    readStdin: async () => "",
  };
  const opened = openSessionDeps(deps, "tick");
  if (!opened.ok) throw new Error(opened.error);
  const noCommand = async () => ({ exitCode: 1, stdout: "", stderr: "" });
  return {
    config: loaded.value,
    tracker: never,
    unlocked: (body) => body(),
    lockLost: null,
    store: opened.value.store,
    life: opened.value,
    version: "0.0.0",
    env: {},
    seams: {
      scan: noCommand,
      raiseCap: noCommand,
      spawn: noCommand,
      worker: {
        live: async () => {
          throw new Error("no worker");
        },
        stopUnit: async () => {
          throw new Error("no worker");
        },
      },
    },
    escalation: { to: ["em", "owner"], afterTicks: 3 },
    tell: noCommand,
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  };
}

describe("producers", () => {
  test("the em is down text is exact, holds its form, and passes noticeText", async () => {
    const { downLine } = await loadRules();
    expect(downLine).toBeDefined();
    expect(downLine("em")).toBe(DOWN);
    expect(DOWN).toContain(TICK_NOTICE_FORMS[6] ?? "?");
    expect(noticeText(downLine("em"))).toBe(`devd tick: ${DOWN}`);
  });

  test("the closeout flag text is exact, holds its form, and passes noticeText", async () => {
    const { noCloseoutLine } = await loadRules();
    expect(noCloseoutLine).toBeDefined();
    expect(noCloseoutLine("MOX-9", "p")).toBe(CLOSEOUT);
    expect(CLOSEOUT).toContain(TICK_NOTICE_FORMS[4] ?? "?");
    expect(noticeText(noCloseoutLine("MOX-9", "p"))).toBe(`devd tick: ${CLOSEOUT}`);
  });
});

describe("paths", () => {
  test("the em down report is built by downLine", async () => {
    const lines = await loadLines();
    expect(lines?.downLine).toBeDefined();
    if (lines === null) return;
    const spy = spyOn(lines, "downLine").mockImplementation((a) => `${a} is down SENTINEL-DOWN`);
    restores.push(() => spy.mockRestore());
    const base = rig(new FakeClock(1_000));
    const told: string[][] = [];
    const ctx = {
      ...base,
      tell: async (argv: readonly string[]) => {
        told.push([...argv]);
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    };
    const flag = { card: "A-1", key: "A-1:blocked", text: "A-1 is blocked: R" };
    await escalate("p", ctx, [flag], () => {});
    expect(spy).toHaveBeenCalledWith("em");
    const sent = told.map((t) => t[2] ?? "");
    expect(sent[0]).toBe("devd tick: em is down SENTINEL-DOWN");
    expect(sent[0]).toContain("SENTINEL-DOWN");
  });

  test("the closeout flag is built by noCloseoutLine", async () => {
    const lines = await loadLines();
    expect(lines?.noCloseoutLine).toBeDefined();
    if (lines === null) return;
    const spy = spyOn(lines, "noCloseoutLine").mockImplementation(
      (c, p) => `${c} landed with no closeout SENTINEL-${p}`,
    );
    restores.push(() => spy.mockRestore());
    const clock = new FakeClock(10_000_000);
    const ctx = rig(clock);
    ctx.store.appendEvent("card.landed", { card: "MOX-9", connection: "c" });
    clock.advance(601_000);
    const written: FlagWritten[] = [];
    await closeoutHandoff(ctx, "p", written);
    expect(spy).toHaveBeenCalledWith("MOX-9", "p");
    expect(written).toHaveLength(1);
    expect(written[0]?.text).toBe("MOX-9 landed with no closeout SENTINEL-p");
    const stored = ctx.store.eventsOfKind("tick.flag").map((e) => e.data.text);
    expect(stored[0]).toBe("MOX-9 landed with no closeout SENTINEL-p");
  });
});
