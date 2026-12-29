import { Database } from "bun:sqlite";
import { beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { openMissingNeedBlockers } from "../../../src/core/owner-need.ts";
import { Store } from "../../../src/core/store.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { CHILD_START_HEADROOM_MS } from "../../helpers/budget.ts";
import { buildHostBinary, exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

setDefaultTimeout(30_000);
beforeAll(async () => {
  await buildHostBinary();
}, 5_000);

const EM = "22222222-2222-4222-8222-222222222222";
const OPS = "33333333-3333-4333-8333-333333333333";

/** A scratch home with an EM and an operator session and one promoted need for FRX-2050. */
function world(config: object = {}) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ operator: { enabled: true }, ...config }),
  );
  const path = join(home, ".devd", "devd.db");
  const opened = Store.open(path, new FakeClock(1_000));
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const sessions: [string, string, "em" | "operator"][] = [
    [EM, "em", "em"],
    [OPS, "ops", "operator"],
  ];
  for (const [id, name, role] of sessions)
    store.insertSession({
      session_id: id,
      name,
      role,
      card_id: null,
      project: null,
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: "/w",
      status: "running",
      started_at: 1,
    });
  store.appendEvent("owner_need.added", {
    card: "FRX-2050",
    what: "accept or redo the test post",
    env: null,
    machine: "hq",
    project: null,
    by: "ops",
    reply: ["accept", "redo"],
  });
  openMissingNeedBlockers(store);
  store.close();
  const db = new Database(path);
  db.run("UPDATE sessions SET secret_hash = ? WHERE session_id = ?", [
    hashSessionSecret("test-secret"),
    EM,
  ]);
  const met = () =>
    db
      .query<{ n: number }, []>("SELECT COUNT(*) AS n FROM events WHERE kind = 'owner_need.met'")
      .get()?.n ?? -1;
  return { home, db, met };
}

async function devd(home: string, args: string[], extra: Record<string, string>, stdin = "") {
  return exec({
    cmd: await buildHostBinary(),
    args,
    purpose: "test: devd as a process on a scratch home",
    cwd: home,
    env: childEnv(home, extra),
    stdin,
    timeoutMs: CHILD_START_HEADROOM_MS,
  });
}

const EM_ENV = { DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: EM, DEVD_ROLE: "em" };
const prompt = (text: string) =>
  JSON.stringify({ session_id: EM, cwd: "/w", hook_event_name: "UserPromptSubmit", prompt: text });

describe("the owner's answer closes the need on every route", () => {
  test("an owner prompt in an em session meets the need, also with prompt capture off", async () => {
    const w = world({ owner_prompt_capture: false });
    await devd(w.home, ["hook", "UserPromptSubmit"], EM_ENV, prompt("what is FRX-2050 doing?"));
    expect(w.met()).toBe(0);
    await devd(w.home, ["hook", "UserPromptSubmit"], EM_ENV, prompt("FRX-2050 accept, ship it"));
    expect(w.met()).toBe(1);
  });

  test("devd tell from outside a session meets it; a mention with no reply word does not", async () => {
    const w = world();
    const noWord = await devd(w.home, ["tell", "ops", "FRX-2050 status?"], {});
    expect(noWord.exitCode).toBe(0);
    expect(w.met()).toBe(0);
    const told = await devd(w.home, ["tell", "ops", "FRX-2050 redo"], {});
    expect(told.exitCode).toBe(0);
    expect(w.met()).toBe(1);
  });
});
