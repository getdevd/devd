import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { openSessionDeps } from "../../../src/cli/sessions.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { NO_GIT, StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const HQ = { host: "hq.example", user: "devd", key: "/k" };

function setup(worker: boolean) {
  const home = tempDir("devd-worker-no-recover-cli-");
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "claude-sonnet-5-5",
      projects: { p1: { repo: "/r/o/one" } },
      ...(worker ? { hq: HQ } : { maxEngineers: 2 }),
    }),
  );
  const runner = new StubRunner();
  const opened = Store.open(join(home, ".devd", "devd.db"), new FakeClock(2_000));
  if (!opened.ok) throw new Error(opened.error.kind);
  // The 17 October case: a running row whose process has ended, and a gone row with a message.
  const rows: [string, string, "running" | "gone"][] = [
    ["id-a", "eng:A-1", "running"],
    ["id-b", "eng:B-1", "gone"],
  ];
  for (const [id, name, status] of rows) {
    const cwd = join(home, "wt", id);
    mkdirSync(cwd, { recursive: true });
    insertOpen(opened.value, {
      session_id: id,
      name,
      role: "engineer",
      card_id: name.slice(4),
      project: "p1",
      machine: "hq",
      runtime: "fake",
      handle: id,
      cwd,
      status,
      started_at: 1_000,
    });
  }
  opened.value.addMessage({
    kind: "owner-line",
    type: "message",
    from: "owner",
    to: "eng:B-1",
    text: "first",
  });
  opened.value.close();
  const dbPath = join(home, ".devd", "devd.db");
  const read = <T>(body: (s: Store) => T): T => {
    const o = Store.open(dbPath, new FakeClock(9_000));
    if (!o.ok) throw new Error(o.error.kind);
    try {
      return body(o.value);
    } finally {
      o.value.close();
    }
  };
  let factoryCalls = 0;
  const { factory } = fakeFactory({});
  const launched: number[] = [];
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
      runner: () => {
        factoryCalls++;
        return runner;
      },
      git: () => NO_GIT,
      codeHost: () => {
        throw new Error("not used");
      },
      readStdin: async () => "",
      detachRecovery: (id) => launched.push(id),
    };
    return { code: await main(argv, deps), out, err, deps };
  }
  return { cli, runner, read, calls: () => factoryCalls, launched };
}

describe("a worker does not recover sessions from its own store", () => {
  for (const command of ["sessions", "poll"]) {
    test(`devd ${command} on a worker resumes nothing and keeps the ended row gone`, async () => {
      const t = setup(true);
      const res = await t.cli([command]);
      expect(res.code).toBe(0);
      expect(t.runner.resumes).toEqual([]);
      const rows = t.read((s) => s.listSessions());
      expect(rows.find((r) => r.session_id === "id-a")).toMatchObject({
        status: "gone",
        exit_reason: null,
      });
      expect(rows.find((r) => r.session_id === "id-b")?.auto_resumes).toBe(0);
    });

    test(`devd ${command} on HQ leaves recovery to tick`, async () => {
      const t = setup(false);
      const res = await t.cli([command]);
      expect(res.code).toBe(0);
      if (command === "sessions") {
        expect(t.runner.resumes).toEqual([]);
        expect((await t.cli(["tick"])).code).toBe(0);
      }
      expect(t.runner.resumes).toContain("id-b");
    });
  }

  test("devd tell on a worker opens no session deps and stores the message", async () => {
    const t = setup(true);
    const res = await t.cli(["tell", "eng:B-1", "go"]);
    expect(res.out).toMatch(/^queued \d+\n$/);
    expect(t.calls()).toBe(0);
    expect(t.runner.resumes).toEqual([]);
    const pending = t.read((s) => s.pendingMessages(["eng:B-1"]));
    expect(res.out).toBe(`queued ${pending.find((m) => m.text === "go")?.id}\n`);
    expect(t.launched).toEqual([]);
    expect(t.calls()).toBe(0);
    expect(t.runner.resumes).toEqual([]);
    expect(pending.map((m) => [m.to_addr, m.text, m.acked_at])).toContainEqual([
      "eng:B-1",
      "go",
      null,
    ]);
  });

  test("devd tell on HQ stores the message; tick opens session deps and recovers it", async () => {
    const t = setup(false);
    const res = await t.cli(["tell", "eng:B-1", "go"]);
    expect(res.out).toMatch(/^queued \d+\n$/);
    expect(t.calls()).toBe(0);
    expect(t.launched).toEqual([]);
    expect(t.runner.resumes).toEqual([]);
    expect((await t.cli(["tick"])).code).toBe(0);
    expect(t.calls()).toBeGreaterThan(0);
    expect(t.runner.resumes).toContain("id-b");
    // The resume text carries the message, so the wake acks it.
    expect(t.read((s) => s.messagesOf(["eng:B-1"]).map((m) => m.text))).toContain("go");
  });

  test("openSessionDeps sets recoverSessions from the hq config", async () => {
    for (const worker of [true, false]) {
      const t = setup(worker);
      const opened = openSessionDeps((await t.cli(["sessions"])).deps, "sessions");
      if (!opened.ok) throw new Error(opened.error);
      expect(opened.value.recoverSessions).toBe(!worker);
      opened.value.store.close();
    }
  });
});
