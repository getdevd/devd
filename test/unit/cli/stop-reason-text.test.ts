import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { resumeCommand, sessionsCommand } from "../../../src/cli/sessions.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { HQ } from "../../../src/sessions/spawn.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { fakeProbe } from "../../helpers/preflight.ts";
import { NO_GIT, StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const VERSION = "0.8.61";

function setup(texts: Record<string, string[]>, done: readonly string[] = []) {
  const home = tempDir("devd-stop-text-");
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ claude_model: "claude-sonnet-5-5", projects: { p: { repo: "/r/o/one" } } }),
  );
  const clock = new FakeClock(1_000_000);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const names = ["S-1", "S-2", "S-3"];
  for (const name of names) {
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
    store.recordSessionExit(`id-${name}`, done.includes(name) ? "done" : "stop");
  }
  for (const [name, list] of Object.entries(texts))
    for (const reason of list)
      store.appendEvent("session.stop-reason", { session: `id-${name}`, actor: "x", reason });
  store.appendEvent("session.stop-reason", { session: "id-other", actor: "x", reason: "other" });
  const runner = new StubRunner();
  const { factory } = fakeFactory({});
  async function run(cmd: typeof sessionsCommand, argv: readonly string[]) {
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
      probe: fakeProbe({ devdVersion: async () => ({ exitCode: 0, output: VERSION }) }),
      version: VERSION,
      tracker: factory,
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
    const code = await cmd(argv, deps);
    expect(code).toBe(0);
    return out;
  }
  return { run };
}

const two = ["old", "idle 10 minutes"];

const Shape = z.object({
  sessions: z.array(z.object({ name: z.string(), stop_reason: z.string().nullable() })),
});

async function rows(t: ReturnType<typeof setup>) {
  const json = JSON.parse(await t.run(sessionsCommand, ["--cached", "--json"]));
  const table = await t.run(sessionsCommand, ["--cached"]);
  return { json: Shape.parse(json).sessions, table };
}

describe("stop reason text", () => {
  test("the newest event of the session shows in the cell and the JSON", async () => {
    const t = setup({ "S-1": two });
    const { json, table } = await rows(t);
    expect(json.find((r) => r.name === "S-1")?.stop_reason).toBe("idle 10 minutes");
    expect(table).toContain("stop: idle 10 minutes");
    expect(table).not.toContain("other");
  });

  test("no event leaves stop and null; a done row ignores its event", async () => {
    const t = setup({ "S-3": ["late"] }, ["S-3"]);
    const { json, table } = await rows(t);
    expect(json.find((r) => r.name === "S-1")?.stop_reason).toBeNull();
    expect(json.find((r) => r.name === "S-3")?.stop_reason).toBeNull();
    expect(table).not.toContain("stop:");
    expect(table).not.toContain("late");
  });

  test("the cell cuts the text to 80 characters, the JSON keeps all", async () => {
    const long = "x".repeat(100);
    const t = setup({ "S-1": [long] });
    const { json, table } = await rows(t);
    expect(json.find((r) => r.name === "S-1")?.stop_reason).toBe(long);
    expect(table).toContain(`stop: ${"x".repeat(80)}`);
    expect(table).not.toContain("x".repeat(81));
  });

  test("resume prints the last stop line only when an event exists", async () => {
    const t = setup({ "S-1": two });
    const withEvent = await t.run(resumeCommand, ["S-1"]);
    expect(withEvent.startsWith("last stop: idle 10 minutes\n")).toBe(true);
    expect(withEvent.slice("last stop: idle 10 minutes\n".length)).toContain("S-1");
    const without = await setup({ "S-1": two }).run(resumeCommand, ["S-2"]);
    expect(without).toContain("S-2");
    expect(without).not.toContain("last stop");
  });
});
