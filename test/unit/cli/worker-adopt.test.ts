import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { NO_GIT, StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const SID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const REQUEST = {
  session_id: SID,
  name: "eng:A-1",
  card: "A-1",
  project: "p1",
  handle: "unit-1",
  cwd: "/clone/.devd/worktrees/A-1",
  clone_root: "/clone",
  started_at: 1_000,
};

function setup() {
  const home = tempDir("devd-worker-adopt-");
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "claude-sonnet-5-5",
      projects: { p1: { repo: "/r/o/one" } },
      hq: { host: "hq.example", user: "devd", key: "/k" },
    }),
  );
  async function worker(verb: string, request: object) {
    let out = "";
    const { factory } = fakeFactory({});
    const deps: CliDeps = {
      clock: new FakeClock(5_000),
      env: { HOME: home },
      cwd: home,
      out: (t) => {
        out += t;
      },
      err: () => {},
      which: () => null,
      tracker: factory,
      reviewer: () => {
        throw new Error("not used");
      },
      verifyResults: storedVerifyResults,
      runner: () => new StubRunner(),
      git: () => NO_GIT,
      codeHost: () => {
        throw new Error("not used");
      },
      readStdin: async () => JSON.stringify(request),
    };
    const code = await main(["worker", verb], deps);
    const parsed = z
      .looseObject({ result: z.string() })
      .safeParse(out === "" ? null : JSON.parse(out));
    return { code, reply: parsed.success ? parsed.data : { result: "no-reply" } };
  }
  const read = <T>(body: (s: Store) => T): T => {
    const o = Store.open(join(home, ".devd", "devd.db"), new FakeClock(9_000));
    if (!o.ok) throw new Error(o.error.kind);
    try {
      return body(o.value);
    } finally {
      o.value.close();
    }
  };
  return { worker, read };
}

describe("devd worker adopt", () => {
  test("records a gone session and its worktree, so the worker no longer says unknown", async () => {
    const t = setup();
    expect((await t.worker("status", { session_id: SID })).reply.result).toBe("unknown");
    const res = await t.worker("adopt", REQUEST);
    expect(res).toEqual({ code: 0, reply: { result: "adopted", session_id: SID } });
    expect(t.read((s) => s.getSession(SID))).toMatchObject({
      name: "eng:A-1",
      card_id: "A-1",
      status: "gone",
      cwd: REQUEST.cwd,
      handle: "unit-1",
    });
    expect(t.read((s) => s.getWorktree("A-1", "hq"))).toMatchObject({
      path: REQUEST.cwd,
      branch: "devd/A-1",
    });
    expect((await t.worker("status", { session_id: SID })).reply.result).not.toBe("unknown");
  });

  test("an identical repeat changes nothing", async () => {
    const t = setup();
    await t.worker("adopt", REQUEST);
    const again = await t.worker("adopt", REQUEST);
    expect(again.reply).toEqual({ result: "already-known", session_id: SID });
  });

  test("a gone row at another path is replaced by the new worktree", async () => {
    const t = setup();
    await t.worker("adopt", REQUEST);
    const moved = { ...REQUEST, cwd: "/clone2/.devd/worktrees/A-1" };
    const again = await t.worker("adopt", moved);
    expect(again.reply).toEqual({ result: "adopted", session_id: SID });
    expect(t.read((s) => s.getSession(SID))?.cwd).toBe(moved.cwd);
    expect(t.read((s) => s.getWorktree("A-1", "hq"))?.path).toBe(moved.cwd);
  });
});
