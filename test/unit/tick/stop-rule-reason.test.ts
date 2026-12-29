/** A tick stop goes through `stopSessionLocked` and records the rule's `why` as the stop reason. */
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { sessionsCommand } from "../../../src/cli/sessions.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { CardId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import { HQ } from "../../../src/sessions/spawn.ts";
import { stopFinished } from "../../../src/tick/finish.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { fakeProbe } from "../../helpers/preflight.ts";
import { NO_GIT, StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";
import { C1, world } from "../../helpers/verify-landed-world.ts";

const Shape = z.object({
  sessions: z.array(z.object({ name: z.string(), stop_reason: z.string().nullable() })),
});

const exitOf = (store: Store, session: string) =>
  store.eventsOfKind("session.exit").find((e) => e.data.session === session);

describe("rule stops record the rule's why", () => {
  test("verify-stop", async () => {
    const w = world();
    w.land(C1);
    const v = w.verifierAt(1);
    w.report(C1, "FAIL");
    await w.run();
    const e = exitOf(w.store, v);
    expect(e?.data.rule).toBe("verify-stop");
    expect(e?.data.why).toContain("newer than the start of the verifier");
    const row = w.store.getSession(v);
    expect(row?.stop_actor).toBe("tick");
    expect(row?.stop_reason).toBe(String(e?.data.why));
  });

  test("release-stop", async () => {
    const w = world();
    w.land(C1);
    const id = w.engineer();
    await w.run();
    const e = exitOf(w.store, id);
    expect(e?.data.rule).toBe("release-stop");
    expect(e?.data.why).toBe("the landing of A-1 is released to its verifier");
    expect(w.store.getSession(id)?.stop_reason).toBe(String(e?.data.why));
  });

  test("finish", async () => {
    const dir = tempDir();
    const keyFile = join(dir, "linear.key");
    writeFileSync(keyFile, "key\n");
    const machines: NonNullable<Config["machines"]> = { hq: { slots: 4 } };
    const config: Config = {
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
      projects: { p: { repo: "/r", connection: "c" } },
      linear: { key_file: keyFile },
      machines,
      maxEngineers: 4,
    };
    const clock = new FakeClock(1_800_000_000_000);
    const opened = Store.open(join(dir, "devd.db"), clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    const store = opened.value;
    const fake = new FakeTracker([
      { id: "s-todo", name: "Todo" },
      { id: "s-progress", name: "In Progress" },
      { id: "s-review", name: "In Review" },
      { id: "s-done", name: "Done", type: "completed" },
    ]);
    const runner = new StubRunner();
    const life: LifecycleDeps = {
      store,
      runner,
      runnerFor: () => runner,
      machines,
      maxEngineers: 4,
      clock,
      lockDir: join(dir, "locks"),
      rolesDir: tempDir(),
      ensure: async () => ok(undefined),
    };
    const none = async () => ({ exitCode: 0, stdout: "", stderr: "" });
    const ctx: TickCtx = {
      config,
      tracker: fakeFactory({ c: fake }).factory,
      unlocked: async (body) => body(),
      lockLost: null,
      store,
      life,
      version: "0.0.0",
      env: { HOME: dir, K: "key" },
      seams: {
        scan: none,
        raiseCap: none,
        spawn: none,
        worker: {
          live: async () => {
            throw new Error("no worker");
          },
          stopUnit: async () => {
            throw new Error("no worker");
          },
        },
      },
      escalation: { to: [], afterTicks: 1 },
      tell: none,
      tally: newTally(),
      resumed: { landed: false },
      failed: false,
    };
    const sid = "9be4f037-f8b6-40f1-906d-6e1201d9d5ce";
    const commit = "b".repeat(40);
    store.recordMerge({
      card_id: CardId.parse("A-1"),
      repo: "/r",
      merge_time: 1,
      card_class: "1-3",
    });
    store.appendEvent("card.landed", { card: "A-1", connection: "c" });
    store.recordLanding(CardId.parse("A-1"), commit);
    store.recordPmvVerdict(
      {
        card_id: CardId.parse("A-1"),
        commit_sha: commit,
        verdict: "PASS",
        criteria: JSON.stringify([{ n: 1, verdict: "PASS", evidence: "e" }]),
      },
      { input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 },
    );
    fake.put("A-1", "Done");
    store.insertSession({
      session_id: sid,
      name: "eng:A-1",
      role: "engineer",
      card_id: "A-1",
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: sid,
      cwd: dir,
      status: "running",
      started_at: 1,
    });
    runner.status_.set(sid, "running");
    await stopFinished(ctx, "p", [
      {
        card_id: "A-1",
        machine: "hq",
        state: "running",
        attention: "ok",
        idle_s: 600,
        tool_running: false,
      },
    ]);
    const e = exitOf(store, sid);
    expect(e?.data.rule).toBe("finish");
    expect(e?.data.why).toBe("card A-1 is closed");
    expect(store.getSession(sid)?.stop_actor).toBe("tick");
    expect(store.getSession(sid)?.stop_reason).toBe("card A-1 is closed");
  });
});

describe("the sessions output", () => {
  test("a rule's reason shows, and a typed reason is not replaced", async () => {
    const home = tempDir("devd-stop-rule-");
    mkdirSync(join(home, ".devd"));
    writeFileSync(
      join(home, ".devd", "config.json"),
      JSON.stringify({ claude_model: "claude-sonnet-5-5", projects: { p: { repo: "/r/o/one" } } }),
    );
    const clock = new FakeClock(1_000_000);
    const opened = Store.open(join(home, ".devd", "devd.db"), clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    const store = opened.value;
    for (const name of ["S-1", "S-2"])
      store.insertSession({
        session_id: `id-${name}`,
        name,
        role: "tl",
        card_id: null,
        project: "p",
        machine: HQ,
        runtime: "fake",
        handle: `id-${name}`,
        cwd: home,
        status: "running",
        started_at: 1_000,
      });
    store.recordSessionExit("id-S-1", "stop", undefined, {
      actor: "tick",
      reason: "rule says why",
    });
    store.recordSessionExit("id-S-2", "stop", undefined, { actor: "owner", reason: "stop" });
    store.appendEvent("session.stop-reason", {
      session: "id-S-2",
      actor: "owner",
      reason: "by hand",
    });
    const runner = new StubRunner();
    const run = async (argv: readonly string[]) => {
      let out = "";
      const deps: CliDeps = {
        clock,
        env: { HOME: home },
        cwd: home,
        out: (t) => {
          out += t;
        },
        err: () => {},
        which: () => null,
        probe: fakeProbe({ devdVersion: async () => ({ exitCode: 0, output: "0.8.61" }) }),
        version: "0.8.61",
        tracker: fakeFactory({}).factory,
        reviewer: () => {
          throw new Error("not used");
        },
        verifyResults: () => {
          throw new Error("not used");
        },
        runner: () => runner,
        git: () => NO_GIT,
        codeHost: () => {
          throw new Error("not used");
        },
        readStdin: async () => "",
      };
      expect(await sessionsCommand(argv, deps)).toBe(0);
      return out;
    };
    const json = Shape.parse(JSON.parse(await run(["--cached", "--json"])));
    const by = Object.fromEntries(json.sessions.map((s) => [s.name, s.stop_reason]));
    expect(by["S-1"]).toBe("rule says why");
    expect(by["S-2"]).toBe("by hand");
    const table = await run(["--cached"]);
    expect(table).toContain("stop: rule says why");
    expect(table).toContain("stop: by hand");
  });
});
