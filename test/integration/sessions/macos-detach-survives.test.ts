import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { MemoryLogger } from "../../../src/core/log.ts";
import { run } from "../../../src/core/run.ts";
import { childEnv } from "../../helpers/env.ts";
import { killGroupQuietly, pollGroup } from "../../helpers/proc.ts";
import { sessionIdOf } from "../../helpers/session-id.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** The deadline of each real child here. A test makes at most this wait for the parent, then
 * `CLEANUP_MS` for the kill and reap; the parent's own handshake gives up after 3 s, inside
 * the first. The longest chain is 5 + 3 = 8 s, and the file's setup adds under 1 s. */
const CHILD_MS = 5_000;
const CLEANUP_MS = 3_000;
/** A test's own limit: above the 8 s chain and the setup. */
const TEST_MS = 9_000;

/** Runs a real process under a deadline the real clock enforces. */
async function exec(cmd: string, args: string[], env: Record<string, string>) {
  const clock = new SupervisedClock(0);
  const res = await run(
    {
      cmd,
      args,
      purpose: "test: a real process for the detach test",
      // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires.
      timeoutMs: CHILD_MS,
      env,
    },
    { clock, logger: new MemoryLogger(clock) },
  );
  if (!res.ok) throw new Error(`could not start ${cmd}: ${JSON.stringify(res.error)}`);
  expect(res.value.timedOut).toBe(false);
  return res.value;
}

const src = (path: string) => JSON.stringify(join(import.meta.dir, "../../..", path));

/**
 * Runs `devd.detach(["30"])` in a parent that exits when the stand-in devd has recorded
 * itself. The stand-in writes its pid, its secret, its own session id and the session id
 * of its parent (still alive then), and then sleeps for the number of seconds it gets.
 */
async function detachFrom(secret?: string) {
  const dir = tempDir();
  const out = (name: string) => join(dir, name);
  mkdirSync(join(dir, "bin"));
  writeFileSync(
    join(dir, "bin", "devd"),
    `#!/bin/sh
echo $$ > "${out("pid")}"
echo "$DEVD_SESSION_SECRET" > "${out("secret")}"
${sessionIdOf("$$")} > "${out("child-sid")}"
${sessionIdOf("$PPID")} > "${out("parent-sid")}"
touch "${out("done")}"
exec sleep "$1"
`,
  );
  chmodSync(join(dir, "bin", "devd"), 0o755);
  const parentEnv = {
    HOME: dir,
    PATH: `${join(dir, "bin")}:/usr/bin:/bin`,
    ...(secret === undefined ? {} : { DEVD_SESSION_SECRET: secret }),
  };
  const script = join(dir, "parent.ts");
  writeFileSync(
    script,
    `import { existsSync } from "node:fs";
import { createMacosRunner } from ${src("src/sessions/macos/runner.ts")};
import { FakeClock } from ${src("src/core/clock.ts")};
import { MemoryLogger } from ${src("src/core/log.ts")};
const clock = new FakeClock(0);
const r = createMacosRunner({ clock, logger: new MemoryLogger(clock), lockDir: ${JSON.stringify(dir)}, model: "m", env: ${JSON.stringify(parentEnv)} });
const res = await r.detach(["30"]);
if (!res.ok) { console.error(res.error); process.exit(1); }
const end = Date.now() + 3000;
while (!existsSync(${JSON.stringify(out("done"))})) {
  if (Date.now() > end) { console.error("the child never started"); process.exit(3); }
  await new Promise((r) => setTimeout(r, 10));
}
`,
  );
  const parent = await exec(process.execPath, [script], childEnv(dir));
  const read = (name: string) =>
    existsSync(out(name)) ? readFileSync(out(name), "utf8").trim() : "";
  return { dir, parent, read };
}

describe("a detached child", () => {
  test(
    "survives its parent and runs in a session of its own",
    async () => {
      let childPid = 0;
      try {
        const { parent, read } = await detachFrom();
        childPid = Number(read("pid"));
        expect(parent.exitCode).toBe(0);
        expect(childPid).toBeGreaterThan(0);
        // The parent has exited, and the child is still alive.
        expect(() => process.kill(childPid, 0)).not.toThrow();
        expect(read("child-sid")).not.toBe("");
        expect(read("parent-sid")).not.toBe("");
        expect(read("child-sid")).not.toBe(read("parent-sid"));
        expect(read("child-sid")).toBe(String(childPid));
      } finally {
        // The child leads its own session, so its pid is its group: kill it and wait for it.
        if (childPid > 0) {
          killGroupQuietly(childPid);
          expect(await pollGroup(childPid, (members) => members.length === 0, CLEANUP_MS)).toEqual(
            [],
          );
        }
      }
    },
    TEST_MS,
  );

  test(
    "the session secret reaches the child and its file is removed",
    async () => {
      let childPid = 0;
      try {
        const { dir, parent, read } = await detachFrom("s3cret-value");
        childPid = Number(read("pid"));
        expect(parent.exitCode).toBe(0);
        expect(read("secret")).toBe("s3cret-value");
        expect(readdirSync(dir).filter((f) => f.startsWith("secret-handoff"))).toEqual([]);
      } finally {
        if (childPid > 0) {
          killGroupQuietly(childPid);
          expect(await pollGroup(childPid, (members) => members.length === 0, CLEANUP_MS)).toEqual(
            [],
          );
        }
      }
    },
    TEST_MS,
  );
});
