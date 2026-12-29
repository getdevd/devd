import { afterEach, expect, test } from "bun:test";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { RepoConfig } from "../../../src/core/config.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { Store } from "../../../src/core/store.ts";
import { type Ctx, repoCommand } from "../../../src/verify/verify.ts";
import { tempDir } from "../../helpers/tmp.ts";

const realSpawn: unknown = Reflect.get(Bun, "spawn");
afterEach(() => {
  Reflect.set(Bun, "spawn", realSpawn);
});

/** A child whose stdout and stderr the test feeds by hand, and whose end it triggers. */
function gatedChild(code: number) {
  const enc = new TextEncoder();
  let out!: ReadableStreamDefaultController<Uint8Array>;
  let errc!: ReadableStreamDefaultController<Uint8Array>;
  let finish!: (c: number) => void;
  const exited = new Promise<number>((r) => {
    finish = r;
  });
  const child = {
    pid: 2_147_483_646,
    stdout: new ReadableStream<Uint8Array>({
      start: (c) => {
        out = c;
      },
    }),
    stderr: new ReadableStream<Uint8Array>({
      start: (c) => {
        errc = c;
      },
    }),
    exited,
    exitCode: code,
    signalCode: null,
    kill: () => {},
  };
  Reflect.set(Bun, "spawn", () => child);
  return {
    stdout: (t: string) => out.enqueue(enc.encode(t)),
    stderr: (t: string) => errc.enqueue(enc.encode(t)),
    end: () => {
      out.close();
      errc.close();
      finish(code);
    },
  };
}

const tick = async () => {
  for (let i = 0; i < 200; i++) await Promise.resolve();
};

function setup() {
  const home = tempDir("live-home-");
  const root = join(tempDir("live-root-"), "repo");
  const clock = new FakeClock(1_700_000_000_000);
  const store = Store.open(join(home, "devd.db"), clock);
  if (!store.ok) throw new Error(store.error.kind);
  const notices: string[] = [];
  const logger = new MemoryLogger(clock);
  const config = RepoConfig.parse({
    lint: ["stub-lint"],
    test: ["stub-test"],
    test_report: ".devd/junit.xml",
    command_timeout_ms: 60_000,
  });
  const ctx: Ctx = {
    deps: {
      clock,
      logger,
      env: { HOME: home },
      store: store.value,
      lockDir: join(home, "locks"),
      notice: (l) => void notices.push(l),
    },
    root,
    card: "MOX-9",
    config,
  };
  return { ctx, home, notices, logger };
}

/** The file path the run printed; the assertion fails when no path was printed. */
const pathOf = (notices: readonly string[]) => {
  const path = /written to (\S+)/.exec(notices.join(""))?.[1];
  expect(path).toBeDefined();
  return path ?? "";
};

test("the file holds line 1 while the test command waits and both lines after", async () => {
  const { ctx, notices } = setup();
  const child = gatedChild(0);
  const running = repoCommand(ctx, "test");
  await tick();
  child.stdout("line 1\n");
  await tick();
  const path = pathOf(notices);
  expect(readFileSync(path, "utf8")).toContain("line 1");
  expect(readFileSync(path, "utf8")).not.toContain("line 2");
  child.stdout("line 2\n");
  child.end();
  expect(await running).toBeNull();
  expect(readFileSync(path, "utf8")).toContain("line 1\nline 2");
});

test("the file is private, under push-output, and its path comes once before the output", async () => {
  const { ctx, notices, home } = setup();
  const child = gatedChild(0);
  const running = repoCommand(ctx, "test");
  await tick();
  expect(notices).toHaveLength(1);
  const path = pathOf(notices);
  expect(readFileSync(path, "utf8")).toBe("=== verify: the repo's test command ===\n");
  child.stdout("x\n");
  child.end();
  await running;
  expect(notices).toHaveLength(1);
  expect(path.startsWith(join(home, ".devd", "tmp", "push-output", "MOX-9", "t-"))).toBe(true);
  expect(statSync(path).mode & 0o777).toBe(0o600);
});

test("a folder that cannot be made gives the same verdict and one warning", async () => {
  const { ctx, home, logger, notices } = setup();
  // A plain file where the folder tree must go.
  writeFileSync(join(home, ".devd"), "");
  const child = gatedChild(1);
  const running = repoCommand(ctx, "test");
  await tick();
  child.stdout("boom\n");
  child.end();
  const err = await running;
  expect(err?.kind).toBe("tests-failed");
  expect(notices).toEqual([]);
  const warns = logger.lines.filter((l) => l.kind === "message" && l.level === "warn");
  expect(warns).toHaveLength(1);
});

test("a failed run names the live file; a passed run leaves it", async () => {
  const failed = setup();
  const c1 = gatedChild(1);
  const r1 = repoCommand(failed.ctx, "test");
  await tick();
  c1.stdout("FAILED x\n");
  c1.end();
  const err = await r1;
  const text = err !== null && "output" in err ? err.output : "";
  const path = pathOf(failed.notices);
  expect(text).toContain(`all output: ${path}`);
  expect(readFileSync(path, "utf8")).toContain("FAILED x");

  const passed = setup();
  const c2 = gatedChild(0);
  const r2 = repoCommand(passed.ctx, "test");
  await tick();
  c2.stdout("ok\n");
  c2.end();
  expect(await r2).toBeNull();
  const p2 = pathOf(passed.notices);
  expect(existsSync(p2)).toBe(true);
  expect(readFileSync(join(p2, "..", ".devd-temp"), "utf8")).toContain(`max_age_s=${7 * 86400}`);
});

test("the file marks lint stdout and stderr while the command waits", async () => {
  const { ctx, notices } = setup();
  const child = gatedChild(0);
  const running = repoCommand(ctx, "lint");
  await tick();
  child.stdout("to out\n");
  child.stderr("to err\n");
  await tick();
  const text = readFileSync(pathOf(notices), "utf8");
  expect(text).toContain("--- stdout ---\nto out\n");
  expect(text).toContain("--- stderr ---\nto err\n");
  child.end();
  await running;
});
