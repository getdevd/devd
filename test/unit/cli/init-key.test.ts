import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps, InitRunner } from "../../../src/cli/deps.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { depsFor } from "../../helpers/hq-world.ts";
import { acceptBypassMode, schedulerDeps } from "../../helpers/init-scheduler.ts";
import { tempDir } from "../../helpers/tmp.ts";

const RUNNER: InitRunner = {
  os: "linux",
  has: () => true,
  claudeLoggedIn: async () => true,
  run: async () => ({ code: 0, stdout: '{"permissions":{"push":true}}' }),
};
const CONFIG = {
  connections: {
    main: {
      kind: "linear",
      workspace: "w",
      team: "T",
      api_key_env: "LINEAR_KEY",
      states: { ready: "R", in_progress: "P", in_review: "V", done: "D" },
    },
  },
};

function setup(pollEnv: string | null, good: string[]) {
  const root = tempDir();
  acceptBypassMode(root);
  const dir = join(root, ".devd");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "config.json"), JSON.stringify(CONFIG));
  const file = join(dir, "poll.env");
  if (pollEnv !== null) writeFileSync(file, pollEnv, { mode: 0o644 });
  const reads: string[] = [];
  const log = { prompts: 0, reads, err: "" };
  const base = depsFor(
    { home: root, clock: new FakeClock(1_000), env: { PATH: "/opt/bin:/usr/bin" } },
    () => {},
    (t) => (log.err += t),
  );
  const deps: CliDeps = {
    ...base,
    ...schedulerDeps(),
    initRunner: RUNNER,
    initKeyIo: {
      prompt: async () => {
        log.prompts += 1;
        return good[0] ?? "typed";
      },
      read: async (_c, key) => {
        log.reads.push(key);
        return good.includes(key) ? null : "bad key";
      },
    },
  };
  const go = async () => {
    const mod = await import("../../../src/cli/init.ts").catch(() => null);
    expect(mod?.initCommand).toBeDefined();
    return (mod?.initCommand ?? (async () => -1))([], deps);
  };
  return { file, log, go };
}

test("init writes a checked key to poll.env at mode 0600 and keeps other lines", async () => {
  const w = setup("# note\nOTHER=1\nLINEAR_KEY=old\n", ["new"]);
  expect(await w.go()).toBe(0);
  expect(w.log.reads).toEqual(["old", "new"]);
  expect(readFileSync(w.file, "utf8")).toBe("# note\nOTHER=1\nLINEAR_KEY=new\n");
  expect(statSync(w.file).mode & 0o777).toBe(0o600);
});

test("init adds the line to a new poll.env", async () => {
  const w = setup(null, ["k1"]);
  expect(await w.go()).toBe(0);
  expect(existsSync(w.file)).toBe(true);
  expect(readFileSync(w.file, "utf8")).toBe("LINEAR_KEY=k1\n");
  expect(statSync(w.file).mode & 0o777).toBe(0o600);
});

test("init appends the line to a poll.env that has other lines", async () => {
  const w = setup("OTHER=1\n", ["k1"]);
  expect(await w.go()).toBe(0);
  expect(w.log.prompts).toBe(1);
  expect(readFileSync(w.file, "utf8")).toBe("OTHER=1\nLINEAR_KEY=k1\n");
  expect(statSync(w.file).mode & 0o777).toBe(0o600);
});

test("init does not write a key whose read fails and exits non-zero", async () => {
  const before = "OTHER=1\n";
  const w = setup(before, []);
  expect(await w.go()).not.toBe(0);
  expect(w.log.err).toContain("bad key");
  expect(readFileSync(w.file, "utf8")).toBe(before);
});

test("a rerun with a working line does one read and no prompt", async () => {
  const w = setup("LINEAR_KEY=good\n", ["good"]);
  expect(await w.go()).toBe(0);
  expect(w.log.reads).toEqual(["good"]);
  expect(w.log.prompts).toBe(0);
});
