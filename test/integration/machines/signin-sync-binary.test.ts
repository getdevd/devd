/**
 * The program that DEVD_TEST_BINARY names runs `config set staging_signin` on a disposable HQ home.
 * A stand-in for ssh runs each remote command in a shell with the worker home, so the worker's
 * config file receives the entry of HQ.
 */

import { expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildHostBinary, exec } from "../../helpers/cli.ts";
import { childEnv, withPath } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

// One child runs; its deadline is below the 10 s budget of the file.
const CHILD_MS = 8_000;
setDefaultTimeout(10_000);

const ENTRY = {
  secret_project: "p-staging",
  bases: ["qa@example.com"],
  api: "https://api.staging.example.com",
  secret_id: "signin-secret",
  storage_keys: { access: "a", refresh: "r" },
};

test("config set staging_signin puts the entry in the worker file", async () => {
  const binary = await buildHostBinary();
  const root = tempDir("signin-sync-");
  const hq = join(root, "hq");
  const worker = join(root, "worker");
  for (const h of [hq, worker]) mkdirSync(join(h, ".devd", "locks"), { recursive: true });
  const machines = { w1: { ssh: { host: "w1.example", user: "u", key: "/k" }, slots: 2 } };
  const hqConfig = { machines, staging_signin: ENTRY };
  const workerBefore = { engineer_slots: 2, keep: 1 };
  writeFileSync(join(hq, ".devd", "config.json"), JSON.stringify({ machines }));
  writeFileSync(join(worker, ".devd", "config.json"), JSON.stringify(workerBefore));
  const bin = join(root, "bin");
  mkdirSync(bin);
  // The last argument of ssh is the remote command string.
  writeFileSync(
    join(bin, "ssh"),
    `#!/bin/sh\nfor last; do :; done\nHOME='${worker}' exec sh -c "$last"\n`,
  );
  chmodSync(join(bin, "ssh"), 0o755);

  const res = await exec({
    cmd: binary,
    args: ["config", "set", "staging_signin", JSON.stringify(ENTRY)],
    purpose: "test: devd config set staging_signin",
    timeoutMs: CHILD_MS,
    cwd: hq,
    env: childEnv(hq, { PATH: withPath(bin), DEVD_ROLE: "tl" }),
  });
  expect({ code: res.exitCode, err: res.stderr, timedOut: res.timedOut }).toEqual({
    code: 0,
    err: "",
    timedOut: false,
  });
  const after = JSON.parse(readFileSync(join(worker, ".devd", "config.json"), "utf8"));
  expect(after).toEqual({ ...workerBefore, staging_signin: ENTRY });
  expect(JSON.parse(readFileSync(join(hq, ".devd", "config.json"), "utf8"))).toEqual(hqConfig);
});
