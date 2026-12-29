import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { newTally, type TickCtx, tickProject } from "../../../src/tick/pass.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

async function rig(projects: string[], opts: { failFor?: string[] } = {}) {
  const mod = await import("../../../src/tick/rules.ts");
  const dir = tempDir();
  const clock = new FakeClock(1_800_000_000_000);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const config: Config = {
    projects: Object.fromEntries(projects.map((p) => [p, { repo: `/r/${p}` }])),
  };
  const home = join(dir, "home");
  const handoffDir = join(home, ".devd", "handoff");
  mkdirSync(handoffDir, { recursive: true });
  const spawns: { argv: readonly string[]; cwd: string }[] = [];
  const tells: string[][] = [];
  let n = 0;
  const addSession = (project: string, status: "running" | "gone", resumed = true) => {
    clock.advance(1000);
    store.insertSession({
      session_id: `s-${project}-${++n}`,
      name: `tl:${project}`,
      role: "tl",
      card_id: null,
      project,
      machine: "hq",
      runtime: "fake",
      handle: `h${n}`,
      cwd: "/w",
      status,
      started_at: clock.now(),
    });
    // Poll already resumed a lost TL once; the tick restarts after that.
    if (status === "gone" && resumed) store.recordAutoResume(`s-${project}-${n}`, "crash");
  };
  const failing = new Set(opts.failFor ?? []);
  const never = async (): Promise<never> => {
    throw new Error("no such call");
  };
  const ctx = (): TickCtx => ({
    config,
    env: { HOME: home },
    tracker: fakeFactory({}).factory,
    store,
    unlocked: (body) => body(),
    lockLost: null,
    life: { store, clock, runner: new StubRunner(), lockDir: dir, rolesDir: dir },
    version: "0",
    seams: {
      scan: async () => ({ exitCode: 0, stdout: '{"rows":[]}', stderr: "" }),
      raiseCap: never,
      spawn: async (argv, cwd) => {
        spawns.push({ argv, cwd });
        const project = argv[argv.indexOf("--project") + 1] ?? "";
        if (failing.has(project)) return { exitCode: 1, stdout: "", stderr: "no tmux\nmore" };
        addSession(project, "running");
        return { exitCode: 0, stdout: "", stderr: "" };
      },
      worker: { live: never, stopUnit: never },
    },
    tell: async (argv) => {
      tells.push([...argv]);
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    escalation: { to: ["tl", "em", "owner"], afterTicks: 3, noticesPerHour: 1000 },
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  });
  const pass = (project: string) => tickProject(project, ctx(), mod.produceRules);
  const promptOf = (i: number) => {
    const argv = spawns[i]?.argv ?? [];
    return argv.includes("--prompt") ? argv[argv.indexOf("--prompt") + 1] : undefined;
  };
  const handoff = (project: string, text: string) =>
    writeFileSync(join(handoffDir, `tl-${project}.md`), text);
  const gone = (project: string) => {
    for (const r of store.listSessions().filter((r) => r.name === `tl:${project}`))
      if (r.status !== "gone") store.recordSessionExit(r.session_id, null);
  };
  return { addSession, pass, spawns, tells, promptOf, handoff, handoffDir, store, gone };
}

describe("the tick restarts a gone TL session", () => {
  test("starts one session with the handoff, tells the EM once, and stays quiet while it runs", async () => {
    const r = await rig(["p"]);
    r.addSession("p", "gone");
    r.handoff("p", "handoff of p");
    await r.pass("p");
    expect(r.spawns).toHaveLength(1);
    expect(r.spawns[0]?.argv.slice(0, 4)).toEqual(["spawn", "tl", "--project", "p"]);
    expect(r.promptOf(0)).toContain("handoff of p");
    expect(r.tells).toHaveLength(1);
    expect(r.tells[0]?.[1]).toBe("em");
    await r.pass("p");
    expect(r.spawns).toHaveLength(1);
    expect(r.tells).toHaveLength(1);
  });

  test("starts another session after the new one is gone", async () => {
    const r = await rig(["p"]);
    r.addSession("p", "gone");
    r.handoff("p", "h");
    await r.pass("p");
    r.gone("p");
    await r.pass("p");
    expect(r.spawns).toHaveLength(2);
    expect(r.tells).toHaveLength(2);
  });

  test("two gone projects each get a session, a tell and their own handoff", async () => {
    const r = await rig(["a", "b"]);
    for (const p of ["a", "b"]) {
      r.addSession(p, "gone");
      r.handoff(p, `handoff of ${p}`);
    }
    await r.pass("a");
    await r.pass("b");
    expect(r.spawns).toHaveLength(2);
    expect(r.promptOf(0)).toContain("handoff of a");
    expect(r.promptOf(1)).toContain("handoff of b");
    expect(r.tells.map((t) => t[1])).toEqual(["em", "em"]);
  });

  test("a missing handoff starts with the standard prompt and the tell says so", async () => {
    const r = await rig(["p"]);
    r.addSession("p", "gone");
    await r.pass("p");
    expect(r.spawns).toHaveLength(1);
    expect(r.promptOf(0)).toBeUndefined();
    expect(r.tells).toHaveLength(1);
    expect(r.tells[0]?.[2]).toContain("missing");
  });

  test("an unreadable handoff starts with the standard prompt and the tell says so", async () => {
    const r = await rig(["p"]);
    r.addSession("p", "gone");
    // A directory at the file path cannot be read as text.
    mkdirSync(join(r.handoffDir, "tl-p.md"));
    await r.pass("p");
    expect(r.spawns).toHaveLength(1);
    expect(r.promptOf(0)).toBeUndefined();
    expect(r.tells).toHaveLength(1);
    expect(r.tells[0]?.[1]).toBe("em");
    expect(r.tells[0]?.[2]).toContain("could not be read");
  });

  test("a failed start sends one EM tell with the error and the next pass tries again", async () => {
    const r = await rig(["p"], { failFor: ["p"] });
    r.addSession("p", "gone");
    r.handoff("p", "h");
    await r.pass("p");
    expect(r.tells).toHaveLength(1);
    expect(r.tells[0]?.[1]).toBe("em");
    expect(r.tells[0]?.[2]).toContain("no tmux");
    await r.pass("p");
    expect(r.spawns).toHaveLength(2);
  });

  test("a failed start in one project leaves the other project its session and tell", async () => {
    const r = await rig(["a", "b"], { failFor: ["a"] });
    for (const p of ["a", "b"]) {
      r.addSession(p, "gone");
      r.handoff(p, `handoff of ${p}`);
    }
    await r.pass("a");
    await r.pass("b");
    expect(r.spawns).toHaveLength(2);
    expect(r.tells).toHaveLength(2);
    expect(r.tells[0]?.[2]).toContain("no tmux");
    expect(r.tells[1]?.[2]).toContain("started a new one");
    expect(r.promptOf(1)).toContain("handoff of b");
  });

  test("a TL session that devd ended on purpose, or that poll has not resumed, is left alone", async () => {
    const r = await rig(["a", "b"]);
    r.addSession("a", "running");
    r.store.recordSessionExit("s-a-1", "done");
    r.addSession("b", "gone", false);
    await r.pass("a");
    await r.pass("b");
    expect(r.spawns).toHaveLength(0);
    expect(r.tells).toHaveLength(0);
  });

  test("a running TL session starts nothing and asks for no model turn", async () => {
    const r = await rig(["p"]);
    r.addSession("p", "running");
    r.handoff("p", "h");
    await r.pass("p");
    expect(r.spawns).toHaveLength(0);
    expect(r.tells).toHaveLength(0);
  });
});

describe("an empty handoff file", () => {
  test("starts with the standard prompt and the tell says it could not be read", async () => {
    const r = await rig(["p"]);
    r.addSession("p", "gone");
    r.handoff("p", "");
    await r.pass("p");
    expect(r.spawns).toHaveLength(1);
    expect(r.promptOf(0)).toBeUndefined();
    expect(r.tells[0]?.[2]).toContain("could not be read");
  });
});
