import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../../../src/core/config.ts";
import { verifierTrackerKey } from "../../../src/sessions/verifier-tracker-key.ts";
import { tempDir } from "../../helpers/tmp.ts";

const STATES = { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" };

function load(extra: Record<string, unknown> = {}) {
  const path = join(tempDir(), "config.json");
  const linear = (api_key_env: string) => ({
    kind: "linear",
    workspace: "w",
    team: "T",
    api_key_env,
    states: STATES,
  });
  writeFileSync(
    path,
    JSON.stringify({
      connections: { a: linear("A_LINEAR_API_KEY"), b: linear("B_LINEAR_API_KEY") },
      projects: { pa: { repo: "/r", connection: "a" }, pb: { repo: "/r", connection: "b" } },
      ...extra,
    }),
  );
  const loaded = loadConfig(path);
  if (!loaded.ok) throw new Error(JSON.stringify(loaded.error));
  return loaded.value;
}

const ENV = { A_LINEAR_API_KEY: "ka", B_LINEAR_API_KEY: "kb" };

test("a project's key is read by its api_key_env name, and only that one", () => {
  const home = tempDir();
  expect(verifierTrackerKey(load(), "pa", { ...ENV, HOME: home })).toEqual({
    A_LINEAR_API_KEY: "ka",
  });
  expect(verifierTrackerKey(load(), "pb", { ...ENV, HOME: home })).toEqual({
    B_LINEAR_API_KEY: "kb",
  });
});

test("a worker config, an unknown project and an empty key give no key", () => {
  const home = tempDir();
  const worker = load({ hq: { host: "h", user: "u", key: "/k" } });
  expect(verifierTrackerKey(worker, "pa", { ...ENV, HOME: home })).toEqual({});
  expect(verifierTrackerKey(load(), "nope", { ...ENV, HOME: home })).toEqual({});
  expect(verifierTrackerKey(load(), "pa", { A_LINEAR_API_KEY: "", HOME: home })).toEqual({});
});

test("the poll env file of the devd home wins over the environment", () => {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "poll.env"), "A_LINEAR_API_KEY=fromfile\n");
  expect(verifierTrackerKey(load(), "pa", { ...ENV, HOME: home })).toEqual({
    A_LINEAR_API_KEY: "fromfile",
  });
});
