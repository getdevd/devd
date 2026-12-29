/** The event prune runs in the HQ tick pass and never in a pass whose config has an HQ link. */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { z } from "zod";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { tickPass } from "../../../src/cli/tick.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
const DAY = 24 * 60 * 60 * 1000;
const EMPTY = { exitCode: 0, stdout: '{"rows":[]}', stderr: "" };

function world() {
  const dir = tempDir();
  const path = join(dir, "devd.db");
  const clock = new FakeClock(NOW - 30 * DAY);
  const opened = Store.open(path, clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  for (let i = 0; i < 10; i++) store.appendEvent("tick.run", { project: "p" });
  clock.advance(30 * DAY);
  const never = (what: string) => () => {
    throw new Error(`never reaches ${what}`);
  };
  const life: LifecycleDeps = {
    store,
    clock,
    runner: new StubRunner(),
    refreshCard: async () => null,
    lockDir: join(dir, "locks"),
    rolesDir: join(dir, "roles"),
    waitsDir: join(dir, "waits"),
    typeInto: async () => null,
  };
  const deps: CliDeps = {
    clock,
    env: { HOME: dir },
    cwd: dir,
    out: () => {},
    err: () => {},
    which: () => null,
    tracker: never("a tracker"),
    reviewer: never("a reviewer"),
    verifyResults: storedVerifyResults,
    runner: never("a session"),
    git: gitRunner,
    codeHost: never("a code host"),
    readStdin: async () => "",
    tick: {
      seams: {
        scan: async () => EMPTY,
        raiseCap: async () => EMPTY,
        spawn: async () => EMPTY,
        worker: {
          live: async () => ok({ result: "ok", sessions: [], foreign: [], load1: 0, cores: 1 }),
          stopUnit: async () => ok({ result: "stopped", session_id: "s" }),
        },
        tell: async () => EMPTY,
      },
    },
  };
  const oldRows = () => {
    const db = new Database(path, { readonly: true });
    const n = db
      .query("SELECT COUNT(*) AS n FROM events WHERE kind = 'tick.run' AND at < ?")
      .get(NOW - 14 * DAY);
    db.close();
    return z.strictObject({ n: z.number() }).parse(n).n;
  };
  return { store, life, deps, oldRows };
}

describe("the event prune in a tick pass", () => {
  test("an HQ pass deletes the old rows", async () => {
    const w = world();
    expect(w.oldRows()).toBe(10);
    await tickPass(w.deps, { projects: {} } satisfies Config, w.life, main);
    expect(w.oldRows()).toBe(0);
    w.store.close();
  });

  test("a pass whose config has an HQ link leaves them", async () => {
    const w = world();
    const config: Config = {
      projects: {},
      hq: { host: "hq.example", user: "u", key: "/k", port: 22 },
    };
    await tickPass(w.deps, config, w.life, main);
    expect(w.oldRows()).toBe(10);
    w.store.close();
  });
});
