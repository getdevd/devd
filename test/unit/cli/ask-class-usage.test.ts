import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { SessionRunner } from "../../../src/sessions/runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const EM = "00000000-0000-4000-8000-0000000000e1";

async function askClasses(): Promise<readonly string[]> {
  const mod: { ASK_CLASSES?: readonly string[] } = await import("../../../src/core/store.ts");
  expect(mod.ASK_CLASSES).toBeDefined();
  return mod.ASK_CLASSES ?? [];
}

async function run(argv: string[], session?: string) {
  const clock = new FakeClock(5_000);
  const home = tempDir();
  mkdirSync(join(home, ".devd"), { recursive: true });
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ claude_model: "m", projects: { p1: { repo: "/p" } } }),
  );
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  opened.value.insertSession({
    session_id: EM,
    name: "em",
    role: "em",
    card_id: null,
    project: "p1",
    machine: "hq",
    runtime: "fake",
    handle: EM,
    cwd: "/w",
    status: "running",
    started_at: 1,
  });
  const unexpected = async (): Promise<never> => {
    throw new Error("unexpected");
  };
  const runner: SessionRunner = {
    start: unexpected,
    resume: unexpected,
    stop: unexpected,
    idle: unexpected,
    pane: unexpected,
    sendKeys: unexpected,
    activity: unexpected,
    machineSessions: unexpected,
    outsideWork: unexpected,
    once: unexpected,
    detach: unexpected,
    usage: async () => ok(null),
    buckets: async () => ok(null),
    status: async () => ok("running"),
  };
  let out = "";
  let err = "";
  const deps: CliDeps = {
    clock,
    env: {
      HOME: home,
      ...(session === undefined
        ? {}
        : { DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: session }),
    },
    cwd: home,
    out: (t) => {
      out += t;
    },
    err: (t) => {
      err += t;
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
    codeHost: () => {
      throw new Error("no code host");
    },
    git: () => async () => ok({ exitCode: 0, stdout: "", stderr: "" }),
    readStdin: async () => "",
  };
  const code = await main(argv, deps);
  return { code, out, err, store: opened.value };
}

describe("devd ask owner class text", () => {
  test("a refusal for a missing class lists every valid class", async () => {
    const res = await run(["ask", "owner", "BLOCKED q"], EM);
    expect(res.code).toBe(1);
    const classes = await askClasses();
    expect(classes.length).toBeGreaterThan(0);
    for (const cls of classes) expect(res.err).toContain(cls);
  });

  test("the usage line shows --class <class>", async () => {
    const res = await run(["ask"]);
    expect(res.code).not.toBe(0);
    expect(res.err).toContain("[--class <class>]");
  });

  test("the parser accepts every listed class", async () => {
    const classes = await askClasses();
    expect(classes.length).toBeGreaterThan(0);
    for (const cls of classes) {
      const opened = Store.open(join(tempDir(), "devd.db"), new FakeClock(1_000_000));
      if (!opened.ok) throw new Error(opened.error.kind);
      const res = opened.value.pushToOwner({
        kind: "session-ask",
        type: "ask",
        from: "poll",
        text: "BLOCKED may I?",
        class: cls,
      });
      expect(res.ok === false && res.reason === "ask-class").toBe(false);
    }
  });
});
