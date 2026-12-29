import { Database } from "bun:sqlite";
import { beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { CHILD_START_HEADROOM_MS } from "../../helpers/budget.ts";
import { buildHostBinary, exec } from "../../helpers/cli.ts";
import { childEnv, wallSeconds } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

// buildHostBinary only reads the path of the gate's binary: no compile runs here. Each test
// makes at most three child calls of CHILD_MS: 3 x 10 s = 30 s plus setup, below the 130 s
// manifest budget.
setDefaultTimeout(30_000);
beforeAll(async () => {
  await buildHostBinary();
}, 5_000);

const CHILD_MS = CHILD_START_HEADROOM_MS;
const HOUR = 3_600_000;
const TL = "11111111-1111-4111-8111-111111111111";

function scratchHome() {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  const path = join(home, ".devd", "devd.db");
  return { home, path };
}

async function devd(home: string, args: string[], extra: Record<string, string>, stdin = "") {
  return exec({
    cmd: await buildHostBinary(),
    args,
    purpose: "test: devd as a process on a scratch home",
    cwd: home,
    env: childEnv(home, extra),
    stdin,
    timeoutMs: CHILD_MS,
  });
}

describe("TL wake log through the real command", () => {
  test("a TL turn started by a message and one started with none add a row each", async () => {
    const { home, path } = scratchHome();
    const opened = Store.open(path, new FakeClock());
    if (!opened.ok) throw new Error(opened.error.kind);
    opened.value.insertSession({
      session_id: TL,
      name: "tl:P",
      role: "tl",
      card_id: null,
      project: "P",
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: "/w",
      status: "running",
      started_at: 1,
    });
    opened.value.close();
    const db = new Database(path);
    db.run("UPDATE sessions SET secret_hash = ? WHERE session_id = ?", [
      hashSessionSecret("test-secret"),
      TL,
    ]);
    const env = {
      DEVD_SESSION_SECRET: "test-secret",
      DEVD_SESSION_ID: TL,
      DEVD_ROLE: "tl",
      DEVD_PROJECT: "P",
    };
    const prompt = JSON.stringify({ session_id: TL, prompt: "hi" });
    const causes = () =>
      db.query<{ cause: string }, []>("SELECT cause FROM tl_wakes ORDER BY rowid").all();

    expect(await devd(home, ["hook", "UserPromptSubmit"], env, prompt)).toMatchObject({
      exitCode: 0,
    });
    expect(causes()).toEqual([{ cause: "none" }]);

    db.run(
      "INSERT INTO messages (type, from_addr, to_addr, text, message_kind, created_at) VALUES ('message', 'owner', 'tl:P', 'hello', 'owner-line', ?)",
      [wallSeconds() * 1000],
    );
    expect(await devd(home, ["hook", "UserPromptSubmit"], env, prompt)).toMatchObject({
      exitCode: 0,
    });
    expect(causes()).toEqual([{ cause: "none" }, { cause: "owner" }]);
    db.close();
  });

  test("devd wakes prints the counts of the last 24 hours, and nothing for an empty home", async () => {
    const { home, path } = scratchHome();
    const empty = scratchHome();
    const seed = Store.open(path, new FakeClock());
    if (!seed.ok) throw new Error(seed.error.kind);
    seed.value.close();
    const db = new Database(path);
    const add = (session: string, cause: string, age: number) =>
      db.run("INSERT INTO tl_wakes (time, session, cause) VALUES (?, ?, ?)", [
        wallSeconds() * 1000 - age,
        session,
        cause,
      ]);
    add("tl:P", "tick", HOUR);
    add("tl:Q", "tick", 2 * HOUR);
    add("tl:P", "owner", HOUR);
    add("tl:Q", "none", HOUR);
    add("tl:Q", "tick", 25 * HOUR);
    db.close();

    const res = await devd(home, ["wakes"], {});
    expect(res.exitCode).toBe(0);
    expect(
      res.stdout
        .split("\n")
        .filter((l) => l !== "")
        .sort(),
    ).toEqual(["none 1", "owner 1", "tick 2"]);
    const none = await devd(empty.home, ["wakes"], {});
    expect(none).toMatchObject({ exitCode: 0, stdout: "" });
  });
});
