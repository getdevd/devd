/** `fetched` reads the commit back and fetches again when it is not readable yet. */
import { expect, test } from "bun:test";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { fetched } from "../../../src/cli/spec-origin-check.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { err, ok } from "../../../src/core/result.ts";

const SHA = "a".repeat(40);

/** A fake git: `readable` says, per read-back, whether the commit is there. */
function fake(readable: boolean[], timeout = false, slowRead = false) {
  const calls = { fetch: 0, read: 0 };
  const done = (stdout: string, exitCode = 0) => ok({ exitCode, stderr: "fatal", stdout });
  const fetch = () => {
    calls.fetch += 1;
    return timeout ? err("git timed out") : done("");
  };
  const read = () => {
    if (slowRead) return err("git timed out");
    const here = readable[calls.read++] ?? false;
    return here ? done("commit\n") : done("", 128);
  };
  const git: CliDeps["git"] = () => async (req) => {
    const [cmd] = req.args;
    if (cmd === "ls-remote") return done(`${SHA}\tHEAD\n`);
    return cmd === "fetch" ? fetch() : read();
  };
  return { git, calls };
}

const run = (git: CliDeps["git"]) =>
  fetched(
    { cwd: "/r", env: { HOME: "/h" }, clock: new FakeClock(1), out: () => {}, git },
    Config.parse({}),
    "/h",
    "k",
    "/r",
  );

test("a commit readable on the second check gives the snapshot after two fetches", async () => {
  const f = fake([false, true]);
  const r = await run(f.git);
  expect(typeof r === "object" && r.sha).toBe(SHA);
  expect(f.calls.fetch).toBe(2);
});

test("three failed tries make three fetches and end with the count", async () => {
  const f = fake([false, false, false]);
  const r = await run(f.git);
  expect(typeof r === "string" && r.endsWith("not readable after 3 tries")).toBe(true);
  expect(f.calls.fetch).toBe(3);
});

test("a timed out fetch is tried once", async () => {
  const f = fake([], true);
  const r = await run(f.git);
  expect(typeof r === "string" && r).toContain("timed out");
  expect(f.calls.fetch).toBe(1);
});

test("a timed out read-back is tried once", async () => {
  const f = fake([], false, true);
  const r = await run(f.git);
  expect(String(typeof r === "string" ? r : r.sha)).toContain("timed out");
  expect(f.calls.fetch).toBe(1);
});
