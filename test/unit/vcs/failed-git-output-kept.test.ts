import { afterEach, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { clockDeadline } from "../../../src/core/deadline.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { gitRunner, ShipGit } from "../../../src/vcs/git.ts";
import { tempDir } from "../../helpers/tmp.ts";

const realSpawn: unknown = Reflect.get(Bun, "spawn");
afterEach(() => {
  Reflect.set(Bun, "spawn", realSpawn);
});

const stream = (text: string) =>
  new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(new TextEncoder().encode(text));
      c.close();
    },
  });

/** git stub: the probes of `open` pass, `rev-parse --verify` fails, the rest passes. */
function stubGit(root: string) {
  Reflect.set(Bun, "spawn", (argv: string[]) => {
    const args = argv.slice(1);
    const fails = args.includes("--verify");
    const out = args.includes("--show-toplevel") ? root : fails ? "" : "main";
    const code = fails ? 128 : 0;
    return {
      pid: 2_147_483_646,
      stdout: stream(out),
      stderr: stream(fails ? "fatal: Needed a single revision" : ""),
      exited: Promise.resolve(code),
      exitCode: code,
      signalCode: null,
      kill: () => {},
    };
  });
}

test("a failed git step names a file under push-output with its output; a passed step saves none", async () => {
  const home = tempDir("git-failed-home-");
  const repo = join(tempDir("git-failed-repo-"), "repo");
  const clock = new FakeClock(1_700_000_000_000);
  const runner = gitRunner({ clock, logger: new MemoryLogger(clock), env: { HOME: home } });
  stubGit(repo);
  const open = await ShipGit.open(repo, runner, clockDeadline(clock, 30_000), "MOX-8");
  if (!open.ok) throw new Error(open.error.detail);
  // The probes passed: nothing is saved yet.
  expect(existsSync(join(home, ".devd", "tmp", "push-output"))).toBe(false);
  const failed = await open.value.revParse("no-such-ref");
  expect(failed.ok).toBe(false);
  const detail = failed.ok ? "" : failed.error.detail;
  const path = /\nall output: (\S+)$/.exec(detail)?.[1] ?? "";
  expect(existsSync(path)).toBe(true);
  expect(path).toStartWith(join(home, ".devd", "tmp", "push-output", "MOX-8", "t-"));
  expect(readFileSync(path, "utf8")).toContain("fatal: Needed a single revision");
  expect((await open.value.branch()).ok).toBe(true);
  expect(readdirSync(join(home, ".devd", "tmp", "push-output"))).toHaveLength(1);
});
