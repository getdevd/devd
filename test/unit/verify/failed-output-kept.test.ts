import { afterEach, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { RepoConfig } from "../../../src/core/config.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { Store } from "../../../src/core/store.ts";
import { type Ctx, repoCommand, reportRun } from "../../../src/verify/verify.ts";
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

/** A repo command that prints `text` and exits with `code`. */
function stubCommand(text: string, code: number) {
  Reflect.set(Bun, "spawn", () => ({
    pid: 2_147_483_646,
    stdout: stream(text),
    stderr: stream(""),
    exited: Promise.resolve(code),
    exitCode: code,
    signalCode: null,
    kill: () => {},
  }));
}

function ctxOf(): { ctx: Ctx; saved: string } {
  const home = tempDir("failed-output-home-");
  const root = join(tempDir("failed-output-root-"), "repo");
  const clock = new FakeClock(1_700_000_000_000);
  const store = Store.open(join(home, "devd.db"), clock);
  if (!store.ok) throw new Error(store.error.kind);
  const config = RepoConfig.parse({
    lint: ["stub-lint"],
    test: ["stub-test"],
    test_report: ".devd/junit.xml",
    command_timeout_ms: 60_000,
  });
  const deps = {
    clock,
    logger: new MemoryLogger(clock),
    env: { HOME: home },
    store: store.value,
    lockDir: join(home, "locks"),
    notice: () => {},
  };
  return {
    ctx: { deps, root, card: "MOX-7", config },
    saved: join(home, ".devd", "tmp", "push-output"),
  };
}

// 5000 characters of noise after the one line that names the failure.
const LONG = `FIRST-LINE-MARK\n${"noise line of a build log\n".repeat(200)}`;

const STEPS: readonly ("lint" | "test")[] = ["lint", "test"];
for (const which of STEPS) {
  test(`a failed ${which} step saves all its output in a file named for the card and the time`, async () => {
    const { ctx, saved } = ctxOf();
    stubCommand(LONG, 1);
    const err = await repoCommand(ctx, which);
    expect(err?.kind).toBe(which === "lint" ? "lint-failed" : "tests-failed");
    const output = err !== null && "output" in err ? err.output : "";
    const path = /all output: (\S+)$/m.exec(output)?.[1] ?? "";
    expect(existsSync(path)).toBe(true);
    expect(path.startsWith(saved)).toBe(true);
    expect(path.startsWith(join(saved, "MOX-7", "t-"))).toBe(true);
    // The refusal keeps the end; the file holds the start too.
    expect(readFileSync(path, "utf8")).toContain("FIRST-LINE-MARK");
    expect(readFileSync(path, "utf8").length).toBeGreaterThan(5000);
  });

  test(`a passed ${which} step adds no second file to its live output file`, async () => {
    const { ctx, saved } = ctxOf();
    stubCommand(LONG, 0);
    expect(await repoCommand(ctx, which)).toBeNull();
    expect(existsSync(saved) ? readdirSync(join(saved, "MOX-7")) : []).toHaveLength(1);
  });
}

test("a failed fix-check command with no report saves all its output and names the file", async () => {
  const { ctx, saved } = ctxOf();
  stubCommand(LONG, 1);
  const res = await reportRun(ctx, "head", ctx.root, {
    command: ["stub-test"],
    test_files: ["t.test.ts"],
  });
  const detail = !res.ok && res.error.kind === "no-proof" ? res.error.detail : "";
  const path = /all output: (\S+)$/m.exec(detail)?.[1] ?? "";
  expect(existsSync(path)).toBe(true);
  expect(path.startsWith(saved)).toBe(true);
  expect(readFileSync(path, "utf8")).toContain("FIRST-LINE-MARK");
});
