import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { checkSessions } from "../../../src/cli/poll.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

type CallsLib = typeof import("../../../src/tick/calls.ts");
type ScopeLib = typeof import("../../../src/core/call-scope.ts");

let currentCallScope: ScopeLib["currentCallScope"] = () => undefined;

/** The new modules load inside the test, so a base without them fails by assertion. */
async function lib(): Promise<CallsLib> {
  const calls = await import("../../../src/tick/calls.ts").catch(() => null);
  const scope = await import("../../../src/core/call-scope.ts").catch(() => null);
  expect(calls?.TickCalls).toBeDefined();
  expect(scope?.currentCallScope).toBeDefined();
  if (calls === null || scope === null) throw new Error("the call modules are missing");
  currentCallScope = scope.currentCallScope;
  return calls;
}

describe("devd poll session check", () => {
  test("refresh reaches the runner inside a deadline without legacy pane classification", async () => {
    const { TickCalls } = await lib();
    const home = tempDir();
    const devd = join(home, ".devd");
    mkdirSync(devd);
    writeFileSync(join(devd, "config.json"), JSON.stringify({ claude_model: "m" }));
    const clock = new FakeClock(1_000_000);
    const seen = new Map<string, boolean>();
    const runner = new Proxy(new StubRunner(), {
      get(target, prop) {
        const value = Reflect.get(target, prop);
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          seen.set(String(prop), currentCallScope() !== undefined);
          return value.apply(target, args);
        };
      },
    });
    const seed = Store.open(join(devd, "devd.db"), clock);
    if (!seed.ok) throw new Error(seed.error.kind);
    seed.value.insertSession({
      session_id: "s1",
      name: "eng:A-1",
      role: "engineer",
      card_id: "A-1",
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: "h",
      cwd: home,
      status: "running",
      started_at: 1,
    });
    seed.value.close();
    const deps: CliDeps = {
      clock,
      env: { HOME: home },
      cwd: home,
      out: () => {},
      err: () => {},
      which: () => null,
      tracker: () => {
        throw new Error("never");
      },
      reviewer: () => {
        throw new Error("never");
      },
      verifyResults: storedVerifyResults,
      runner: () => runner,
      git: gitRunner,
      codeHost: () => {
        throw new Error("never");
      },
      readStdin: async () => "",
    };
    await checkSessions(
      deps,
      { claude_model: "m" },
      async (life) => {
        await life.runner.status({
          sessionId: "s1",
          name: "eng:A-1",
          runtime: "fake",
          handle: "h",
        });
        return { ok: true, value: { rows: [], warnings: [] } };
      },
      new TickCalls(clock),
    );
    expect(seen.get("status")).toBe(true);
    // Pane classification now belongs to the bounded tick audit.
    expect(seen.has("activity")).toBe(false);
    expect(seen.has("once")).toBe(false);
  });
});
