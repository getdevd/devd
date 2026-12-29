import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { fakeProbe, TEST_VERSION } from "../../helpers/preflight.ts";
import { NO_GIT, StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const OLD = "00000000-0000-4000-8000-0000000000a1";
const NEW = "00000000-0000-4000-8000-0000000000a2";

function setup() {
  const home = tempDir("devd-sessions-superseded-");
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ claude_model: "claude-sonnet-5-5", projects: { p1: { repo: "/r/o/one" } } }),
  );
  const worktree = join(home, "wt");
  mkdirSync(worktree);
  const runner = new StubRunner();
  const { factory } = fakeFactory({});
  const dbPath = join(home, ".devd", "devd.db");
  const withStore = <T>(body: (s: Store) => T): T => {
    const opened = Store.open(dbPath, new FakeClock(2_000));
    if (!opened.ok) throw new Error(opened.error.kind);
    try {
      return body(opened.value);
    } finally {
      opened.value.close();
    }
  };
  const seed = (
    id: string,
    status: "running" | "waiting-in-hook" | "gone",
    started_at: number,
    over: { card_id?: string; role?: "engineer" | "tl"; name?: string } = {},
  ) => {
    const role = over.role ?? "engineer";
    const card = over.card_id ?? "A-1";
    withStore((s) =>
      s.insertSession({
        session_id: id,
        name: over.name ?? (role === "engineer" ? `eng:${card}` : `tl:${card}`),
        role,
        card_id: card,
        project: "p1",
        machine: "hq",
        runtime: "fake",
        handle: id,
        cwd: worktree,
        status,
        started_at,
      }),
    );
    runner.status_.set(id, status === "gone" ? "stopped" : "running");
  };
  async function cli(argv: readonly string[]) {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock: new FakeClock(5_000),
      env: { HOME: home },
      cwd: home,
      out: (t) => {
        out += t;
      },
      err: (t) => {
        err += t;
      },
      which: () => null,
      probe: fakeProbe(),
      version: TEST_VERSION,
      tracker: factory,
      reviewer: () => {
        throw new Error("not used");
      },
      verifyResults: storedVerifyResults,
      runner: () => runner,
      git: () => NO_GIT,
      codeHost: () => {
        throw new Error("not used");
      },
      readStdin: async () => "",
    };
    const code = await main(argv, deps);
    return { code, out, err };
  }
  return { runner, cli, seed, withStore };
}

const ids = (out: string) =>
  out
    .split("\n")
    .slice(1)
    .filter((l) => l !== "")
    .map((l) => l.split(/\s+/).at(-1));

describe("devd sessions hides a replaced ended session", () => {
  test("an ended row with a newer running row of its card is hidden, and --all shows both", async () => {
    const t = setup();
    t.seed(OLD, "gone", 1_000);
    t.seed(NEW, "running", 2_000);
    expect(ids((await t.cli(["sessions"])).out)).toEqual([NEW]);
    expect(ids((await t.cli(["sessions", "--all"])).out).sort()).toEqual([OLD, NEW]);
  });

  test("an ended row with no newer row of its card is still printed", async () => {
    const t = setup();
    t.seed(OLD, "gone", 1_000);
    t.seed(NEW, "running", 2_000, { card_id: "B-1" });
    expect(ids((await t.cli(["sessions"])).out).sort()).toEqual([OLD, NEW]);
  });

  test("the role must match: a newer row of another role hides nothing", async () => {
    const t = setup();
    t.seed(OLD, "gone", 1_000);
    t.seed(NEW, "running", 2_000, { role: "tl" });
    expect(ids((await t.cli(["sessions"])).out).sort()).toEqual([OLD, NEW]);
  });

  test("--json lists every row and flags the older one", async () => {
    const t = setup();
    t.seed(OLD, "gone", 1_000);
    t.seed(NEW, "running", 2_000);
    const rows = JSON.parse((await t.cli(["sessions", "--json"])).out).sessions;
    const flag = (id: string) => rows.find((r: { session_id: string }) => r.session_id === id);
    expect(rows).toHaveLength(2);
    expect(flag(OLD).superseded).toBe(true);
    expect(flag(NEW).superseded).toBe(false);
  });

  test("an older running or waiting row is never hidden, even beside a newer row", async () => {
    const t = setup();
    const MID = "00000000-0000-4000-8000-0000000000a3";
    t.seed(OLD, "waiting-in-hook", 1_000, { name: "eng:A-1w" });
    t.seed(MID, "running", 1_500, { name: "eng:A-1m" });
    t.seed(NEW, "running", 2_000);
    const rows = JSON.parse((await t.cli(["sessions", "--json"])).out).sessions;
    expect(rows.map((r: { superseded: boolean }) => r.superseded)).toEqual([false, false, false]);
    expect(ids((await t.cli(["sessions"])).out).sort()).toEqual([OLD, MID, NEW].sort());
  });

  test("stop and resume still find a hidden session by its id", async () => {
    const t = setup();
    t.seed(OLD, "gone", 1_000);
    t.seed(NEW, "running", 2_000);
    expect(ids((await t.cli(["sessions"])).out)).toEqual([NEW]);
    // Both commands resolve the id; each refuses for its own reason, not for a missing session.
    const stop = await t.cli(["stop", OLD]);
    expect(stop.err).toBe("devd stop: refused: hq/eng:A-1 is not running\n");
    const resume = await t.cli(["resume", OLD]);
    expect(resume.err).not.toMatch(/no such|unknown|not found/i);
    expect(resume.err).toContain("eng:A-1");
  });
});
