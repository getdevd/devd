import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { NO_GIT, StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";
import { COUNTED, ENTRY_SUM, MAIN_ONLY, writeFixture } from "../../helpers/transcript-fixture.ts";

const ID = "5d0e8f3a-1b2c-4d5e-8f90-a1b2c3d4e5f6";

function setup() {
  const home = tempDir("devd-sessions-audit-");
  mkdirSync(join(home, ".devd"));
  const projects = join(home, ".claude", "projects");
  const stub = new StubRunner();
  const calls: string[] = [];
  const runner = new Proxy(stub, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        calls.push(String(prop));
        return value.apply(target, args);
      };
    },
  });
  const { factory } = fakeFactory({});
  const dbPath = join(home, ".devd", "devd.db");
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
  return { home, projects, calls, stub, dbPath, cli };
}

/** A store with one session row holding the given stored figures. */
function populate(
  dbPath: string,
  home: string,
  stored: [number, number, number, number],
  status: "running" | "gone" = "gone",
) {
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ claude_model: "claude-sonnet-5-5" }),
  );
  const opened = Store.open(dbPath, new FakeClock(2_000));
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.insertSession({
    session_id: ID,
    name: "em",
    role: "em",
    card_id: null,
    project: null,
    machine: "hq",
    runtime: "fake",
    handle: ID,
    cwd: home,
    status,
    started_at: 1_000,
  });
  store.recordSessionUsage(ID, {
    input_tokens: stored[0],
    cache_read_tokens: stored[1],
    cache_creation_tokens: stored[2],
    output_tokens: stored[3],
  });
  store.close();
}

/** The store's event log and the session's status, read through a store handle that is then closed. */
function storedEvents(dbPath: string) {
  const opened = Store.open(dbPath, new FakeClock(9_000));
  if (!opened.ok) throw new Error(opened.error.kind);
  try {
    return { events: opened.value.listEvents(), status: opened.value.getSession(ID)?.status };
  } finally {
    opened.value.close();
  }
}

/** The files under the devd home; SQLite's empty -wal and -shm files beside the store are not counted. */
function homeFiles(home: string): string[] {
  return readdirSync(join(home, ".devd"), { recursive: true })
    .map(String)
    .filter((f) => !/\.db-(wal|shm)$/.test(f))
    .sort();
}

describe("devd sessions --audit", () => {
  test("reports the fixture with no store at all, and creates no store file", async () => {
    const t = setup();
    writeFixture(t.projects, ID);
    const before = homeFiles(t.home);
    const json = await t.cli(["sessions", "--audit", ID, "--json"]);
    expect(json.code).toBe(0);
    const report = JSON.parse(json.out);
    expect(report).toMatchObject({
      torn_lines: 1,
      sidechain_entries: 2,
      unnamed_entries: 2,
      duplicate_ids_with_different_usage: 2,
      counted: COUNTED,
      main_only: MAIN_ONLY,
      entry_sum: ENTRY_SUM,
    });
    expect(report.files).toHaveLength(4);
    expect(report.stored).toBeUndefined();
    expect(report.stored_minus_counted).toBeUndefined();

    const text = await t.cli(["sessions", "--audit", ID]);
    expect(text.code).toBe(0);
    expect(text.out).toContain(`counted                  input 83  cache_read 830`);
    expect(text.out).not.toContain("stored");
    expect(text.out.trimEnd().split("\n").at(-1)).toContain("auxiliary calls");
    expect(homeFiles(t.home)).toEqual(before);
    expect(existsSync(t.dbPath)).toBe(false);
  });

  test("with a store holding the session it shows stored and the difference, and writes nothing", async () => {
    const t = setup();
    writeFixture(t.projects, ID);
    populate(t.dbPath, t.home, [24, 240, 2400, 24000], "running");
    t.stub.status_.set(ID, "running");
    const eventsBefore = storedEvents(t.dbPath);
    const bytes = readFileSync(t.dbPath);
    const files = homeFiles(t.home);
    const json = await t.cli(["sessions", "--audit", ID, "--json"]);
    expect(json.code).toBe(0);
    expect(JSON.parse(json.out)).toMatchObject({
      stored: { input: 24, cache_read: 240, cache_creation: 2400, output: 24000, total: 26664 },
      stored_minus_counted: {
        input: -59,
        cache_read: -590,
        cache_creation: -5900,
        output: -59000,
        total: -65549,
      },
    });
    const text = await t.cli(["sessions", "--audit", ID]);
    expect(text.out).toContain("stored_minus_counted     input -59");
    expect(readFileSync(t.dbPath).equals(bytes)).toBe(true);
    expect(homeFiles(t.home)).toEqual(files);
    expect(storedEvents(t.dbPath)).toEqual(eventsBefore);
    expect(t.calls).toEqual([]);
    expect(t.stub.stops).toEqual([]);
    expect(t.stub.resumes).toEqual([]);
  });

  test("a missing transcript exits 1 and writes nothing", async () => {
    const t = setup();
    populate(t.dbPath, t.home, [1, 2, 3, 4]);
    const bytes = readFileSync(t.dbPath);
    const res = await t.cli(["sessions", "--audit", ID]);
    expect(res.code).toBe(1);
    expect(res.err).toContain(`no transcript for ${ID}`);
    expect(res.out).toBe("");
    expect(readFileSync(t.dbPath).equals(bytes)).toBe(true);
  });

  test("an id that is not one path segment is a usage error", async () => {
    const t = setup();
    const res = await t.cli(["sessions", "--audit", "../x"]);
    expect(res.code).toBe(2);
  });
});

describe("devd sessions CACHE column", () => {
  test("shows the cache reads, and TOKENS stays the total of all four", async () => {
    const t = setup();
    populate(t.dbPath, t.home, [6, 250, 70, 23]);
    const res = await t.cli(["sessions"]);
    expect(res.code).toBe(0);
    const [head, row] = res.out.split("\n");
    expect(head).toMatch(/\sTOKENS\s+CACHE\s+SESSION$/);
    expect(row).toMatch(/\s349\s+250\s+\S+$/);
  });
});
