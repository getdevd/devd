import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describeConfigError, loadConfig } from "../../../src/core/config.ts";
import { tempDir } from "../../helpers/tmp.ts";

const base = {
  db_path: "/var/lib/devd/devd.db",
  connections: {
    personal: {
      kind: "linear",
      workspace: "personal",
      team: "MOX",
      api_key_env: "LINEAR_API_KEY",
      states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
    },
  },
};

function load(verifier_env?: unknown) {
  const path = join(tempDir(), "config.json");
  const sandbox = { repo: "/hq/sandbox", connection: "personal" };
  const project = verifier_env === undefined ? sandbox : { ...sandbox, verifier_env };
  writeFileSync(path, JSON.stringify({ ...base, projects: { sandbox: project } }));
  return loadConfig(path);
}

test("a map with two valid entries parses, and a missing map changes nothing", () => {
  const res = load({ DEVD_STAGING_LOG_PROJECT: "test-project", MY_FLAG_2: "x" });
  expect(res.ok && res.value.projects?.sandbox?.verifier_env).toEqual({
    DEVD_STAGING_LOG_PROJECT: "test-project",
    MY_FLAG_2: "x",
  });
  const none = load();
  expect(none.ok && none.value.projects?.sandbox?.verifier_env).toBeUndefined();
});

test("a refused name is refused by name", () => {
  for (const name of ["lower_case", "PATH", "HOME", "GIT_DIR", "GOOGLE_X", "DEVD_ROLE"]) {
    const res = load({ [name]: "x" });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(describeConfigError(res.error)).toContain(name);
  }
});
