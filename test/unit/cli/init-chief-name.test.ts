import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps, InitRunner } from "../../../src/cli/deps.ts";
import { initCommand } from "../../../src/cli/init.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { trackerByKind } from "../../../src/trackers/file.ts";
import { depsFor } from "../../helpers/hq-world.ts";
import { acceptBypassMode, schedulerDeps } from "../../helpers/init-scheduler.ts";
import { tempDir } from "../../helpers/tmp.ts";

const RUNNER = (repo: string): InitRunner => ({
  os: "linux",
  has: () => true,
  claudeLoggedIn: async () => true,
  run: async (argv) => {
    if (argv[0] === "git" && argv[1] === "remote") {
      return { code: 0, stdout: "git@github.com:acme/widgets.git\n" };
    }
    if (argv[0] === "git" && argv[1] === "rev-parse") return { code: 0, stdout: `${repo}\n` };
    return { code: 0, stdout: '{"permissions":{"push":true}}' };
  },
});

/** Runs `devd init` with a test hook that answers each question from `answers`, in order. */
function setup(answers: string[], config: object = {}, seed = true) {
  let terminal = true;
  const root = tempDir();
  acceptBypassMode(root);
  const dir = join(root, ".devd");
  mkdirSync(dir, { recursive: true });
  const cfg = join(dir, "config.json");
  writeFileSync(
    cfg,
    `${JSON.stringify({ ...(seed ? { claude_model: "claude-sonnet-5-5" } : {}), ...config }, null, 2)}\n`,
  );
  const asked: string[] = [];
  let out = "";
  let err = "";
  const queue = [...answers];
  const clock = new FakeClock(1_000);
  const base = depsFor(
    { home: root, clock, env: { PATH: "/opt/bin:/usr/bin" } },
    (t) => {
      out += t;
    },
    (t) => {
      err += t;
    },
  );
  const deps: CliDeps = {
    ...base,
    ...schedulerDeps(),
    initRunner: RUNNER("/r/acme/widgets"),
    initKeyIo: {
      isTTY: () => terminal,
      prompt: async () => {
        throw new Error("a key was asked");
      },
      read: async () => null,
    },
    initLinearIo: {
      ask: async (q) => {
        asked.push(q);
        return queue.shift() ?? "";
      },
      api: () => {
        throw new Error("no Linear call");
      },
    },
    tracker: trackerByKind(() => {
      throw new Error("no Linear tracker");
    }, clock),
  };
  const read = (name: string) => {
    // A missing file is a failed expectation, not a thrown error.
    expect(existsSync(join(dir, name))).toBe(true);
    return JSON.parse(readFileSync(join(dir, name), "utf8"));
  };
  return {
    queue,
    noTerminal: () => {
      terminal = false;
    },
    go: () => initCommand([], deps),
    dir,
    cfg,
    asked,
    out: () => out,
    err: () => err,
    read,
    text: () => readFileSync(cfg, "utf8"),
  };
}

const FILE = ["file", "App", "", "APP"];
const QUESTION = "What do you want to call your chief of staff? (empty: Dave)";
const stored = (w: { cfg: string }) => JSON.parse(readFileSync(w.cfg, "utf8"));

test("the answer Boss is stored and shown on the chief of staff line", async () => {
  const w = setup([...FILE, "Boss"]);
  expect(await w.go()).toBe(0);
  expect(w.asked).toContain(QUESTION);
  expect(stored(w).chief_of_staff.display_name).toBe("Boss");
  const line = w
    .out()
    .split("\n")
    .find((l) => l.startsWith("chief of staff: on"));
  expect(line).toContain("Boss");
});

test("an empty answer stores no key and the line shows Dave", async () => {
  const w = setup([...FILE, ""]);
  expect(await w.go()).toBe(0);
  expect(stored(w).chief_of_staff).toBeUndefined();
  const line = w
    .out()
    .split("\n")
    .find((l) => l.startsWith("chief of staff: on"));
  expect(line).toContain("Dave");
});

test("a name that starts with - prints the rule and asks once more", async () => {
  const w = setup([...FILE, "-bad", "Boss"]);
  expect(await w.go()).toBe(0);
  expect(w.asked.filter((q) => q === QUESTION)).toHaveLength(2);
  expect(w.err()).toContain("a name starts with");
  expect(stored(w).chief_of_staff.display_name).toBe("Boss");
});

test("a second refused name stores no key and the setup goes on", async () => {
  const w = setup([...FILE, "-bad", "-worse"]);
  expect(await w.go()).toBe(0);
  expect(stored(w).chief_of_staff).toBeUndefined();
  expect(w.out()).toContain("chief of staff: on");
});

test("with the key already set there is no question", async () => {
  const w = setup([...FILE], { chief_of_staff: { display_name: "Kit" } });
  expect(await w.go()).toBe(0);
  expect(w.asked).not.toContain(QUESTION);
  expect(stored(w).chief_of_staff.display_name).toBe("Kit");
});

test("with the chief of staff off there is no question", async () => {
  const w = setup([...FILE], { operator: { enabled: false } });
  expect(await w.go()).toBe(0);
  expect(w.asked).not.toContain(QUESTION);
});

test("a second init without a terminal asks no name question and stores none", async () => {
  const w = setup([...FILE, ""]);
  expect(await w.go()).toBe(0);
  w.noTerminal();
  w.asked.length = 0;
  w.queue.push("App", "", "APP");
  expect(await w.go()).toBe(0);
  expect(w.asked).not.toContain(QUESTION);
  expect(stored(w).chief_of_staff).toBeUndefined();
});
