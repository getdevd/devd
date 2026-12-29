/** The `app` setting of a Linear connection: the schema, `devd config set`. */
import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { homeWith, run } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

const states = { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" };
const linear = (key: string, app?: object) => ({
  kind: "linear",
  workspace: "w",
  team: "MOX",
  api_key_env: key,
  ...(app === undefined ? {} : { app }),
  states,
});
const APP = { client_id_env: "APP_ID", client_secret_env: "APP_SECRET" };
const parse = (connections: object) => Config.safeParse({ connections });

describe("config: connection app", () => {
  test("a valid app is accepted; unset stays valid", () => {
    expect(parse({ a: linear("A_KEY", APP) }).success).toBe(true);
    expect(parse({ a: linear("A_KEY") }).success).toBe(true);
  });

  test("a lowercase variable name is refused", () => {
    expect(parse({ a: linear("A_KEY", { ...APP, client_secret_env: "app_secret" }) }).success).toBe(
      false,
    );
  });

  test("an app variable equal to any connection's api_key_env is refused", () => {
    for (const app of [
      { ...APP, client_secret_env: "B_KEY" },
      { ...APP, client_id_env: "A_KEY" },
    ]) {
      expect(parse({ a: linear("A_KEY", app), b: linear("B_KEY") }).success).toBe(false);
    }
  });

  test("equal app names, and an app on a file connection, are refused", () => {
    expect(parse({ a: linear("A_KEY", { ...APP, client_id_env: "APP_SECRET" }) }).success).toBe(
      false,
    );
    const file = join(tempDir(), "t.json");
    writeFileSync(file, "{}");
    expect(parse({ f: { kind: "file", file, app: APP, states } }).success).toBe(false);
  });
});

describe("devd config set connections.<name>.app", () => {
  test("writes and reads back the app; a bad name or a key name is refused", async () => {
    const home = homeWith({ connections: { a: linear("A_KEY") } });
    const file = join(home, ".devd", "config.json");
    const env = { DEVD_ROLE: "tl" };
    const set = (name: string, value: object) =>
      run(["config", "set", name, JSON.stringify(value)], {
        home,
        clock: new FakeClock(1_700_000_000_000),
        env,
      });
    expect((await set("connections.a.app", APP)).code).toBe(0);
    expect(JSON.parse(readFileSync(file, "utf8")).connections.a.app).toEqual(APP);
    expect((await set("connections.nope.app", APP)).code).not.toBe(0);
    expect((await set("connections.a.app", { ...APP, client_id_env: "A_KEY" })).code).not.toBe(0);
    expect(JSON.parse(readFileSync(file, "utf8")).connections.a.app).toEqual(APP);
  });
});
