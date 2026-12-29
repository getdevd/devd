/**
 * install.sh reads the plugin marketplace at the release tag of the requested version,
 * so a later commit on the default branch cannot change the installed plugin version.
 * The claude command is a stub that logs its calls: no network, no real Claude.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { exec, REPO_ROOT } from "../../helpers/cli.ts";
import {
  install,
  type Machine,
  machine,
  SH_MS,
  smallBinary,
} from "../../helpers/install-machine.ts";

const VERSION = "1.2.3";
const BUDGET_MS = 20_000;
const OLD = "1.2.2";

/**
 * A claude stub that logs each call. `listed` says whether the devd-next marketplace
 * exists; `installs` is the plugin version that install and update leave behind.
 */
function stub(env: Machine, opts: { listed: boolean; installs: string; installed?: string }) {
  const versionFile = join(env.root, "plugin-version");
  if (opts.installed !== undefined) writeFileSync(versionFile, opts.installed);
  const list = opts.listed ? "echo '  ❯ devd-next'" : "echo 'No marketplaces configured'";
  writeFileSync(
    join(env.bin, "claude"),
    `#!/bin/sh
[ "$1" = --version ] && { echo "2.1.0 (Claude Code)"; exit 0; }
printf '%s\\n' "$*" >> "${env.claudeLog}"
case "$1 $2 $3" in
  "plugin marketplace list") ${list} ;;
esac
case "$1 $2" in
  "plugin list")
    if [ -f "${versionFile}" ]; then
      printf 'Installed plugins:\\n\\n  ❯ devd-next@devd-next\\n    Version: %s\\n    Scope: user\\n    Status: ✔ enabled\\n' "$(cat "${versionFile}")"
    else echo 'No plugins installed.'; fi ;;
  "plugin install"|"plugin update") echo "${opts.installs}" > "${versionFile}" ;;
esac
exit 0
`,
    { mode: 0o755 },
  );
}

function calls(env: Machine): string[] {
  try {
    return readFileSync(env.claudeLog, "utf8").split("\n").filter(Boolean);
  } catch {
    return [];
  }
}

const marketplaceCalls = (env: Machine) =>
  calls(env).filter((c) => c.startsWith("plugin marketplace") && c !== "plugin marketplace list");

describe("install.sh installs the plugin from the release tag", () => {
  test(
    "with no marketplace, it adds the release repo at the tag of the requested version",
    async () => {
      const env = machine(VERSION, smallBinary(VERSION));
      stub(env, { listed: false, installs: VERSION });
      const res = await install(env, VERSION);
      expect(res.code).toBe(0);
      expect(marketplaceCalls(env)).toEqual([
        `plugin marketplace add example-handle2/devd-next#v${VERSION}`,
      ]);
    },
    BUDGET_MS,
  );

  test(
    "with the marketplace present, it removes it, then adds it again at the tag, and never updates it",
    async () => {
      const env = machine(VERSION, smallBinary(VERSION));
      stub(env, { listed: true, installs: VERSION, installed: "1.0.0" });
      const res = await install(env, VERSION);
      expect(res.code).toBe(0);
      expect(marketplaceCalls(env)).toEqual([
        "plugin marketplace remove devd-next",
        `plugin marketplace add example-handle2/devd-next#v${VERSION}`,
      ]);
      expect(calls(env).some((c) => c.startsWith("plugin marketplace update"))).toBe(false);
    },
    BUDGET_MS,
  );

  test(
    "an installed plugin of another version than the requested one stops the install",
    async () => {
      const env = machine(VERSION, smallBinary(VERSION));
      stub(env, { listed: false, installs: "9.9.9" });
      const res = await install(env, VERSION);
      expect(res.code).not.toBe(0);
      expect(res.output).toContain("devd-next plugin version mismatch");
    },
    BUDGET_MS,
  );

  test(
    "a plugin already at the requested version makes no marketplace call",
    async () => {
      const env = machine(VERSION, smallBinary(VERSION));
      stub(env, { listed: true, installs: VERSION, installed: VERSION });
      const res = await install(env, VERSION);
      expect(res.code).toBe(0);
      expect(res.output).toContain("is already installed");
      expect(calls(env).filter((c) => c.startsWith("plugin marketplace"))).toEqual([]);
    },
    BUDGET_MS,
  );

  test("the script has no syntax error", async () => {
    const res = await exec({
      cmd: "bash",
      args: ["-n", join(REPO_ROOT, "scripts/install.sh")],
      purpose: "test: bash -n install.sh",
      timeoutMs: SH_MS,
    });
    expect(res.exitCode).toBe(0);
  });
});

function statefulStub(
  env: Machine,
  opts: { removeClears: boolean; installFails?: boolean; updateFails?: boolean },
) {
  const state = join(env.root, "plugin-version");
  const market = join(env.root, "market");
  writeFileSync(state, OLD);
  writeFileSync(market, "1");
  const clear = opts.removeClears ? `rm -f "${state}"` : ":";
  const doInstall = opts.installFails
    ? `echo "stub install boom" >&2; exit 1`
    : `echo "${VERSION}" > "${state}"`;
  const doUpdate = opts.updateFails
    ? `echo "stub update boom" >&2; exit 1`
    : `if [ -f "${state}" ]; then echo "${VERSION}" > "${state}"; else echo "Plugin devd-next@devd-next is not installed" >&2; exit 1; fi`;
  writeFileSync(
    join(env.bin, "claude"),
    `#!/bin/sh
[ "$1" = --version ] && { echo "2.1.0 (Claude Code)"; exit 0; }
printf '%s\\n' "$*" >> "${env.claudeLog}"
case "$1 $2 $3" in
  "plugin marketplace list") [ -f "${market}" ] && echo '  ❯ devd-next' ; exit 0 ;;
  "plugin marketplace remove") rm -f "${market}"; ${clear}; exit 0 ;;
  "plugin marketplace add") echo 1 > "${market}"; exit 0 ;;
esac
case "$1 $2" in
  "plugin list")
    if [ -f "${state}" ]; then
      printf 'Installed plugins:\\n\\n  ❯ devd-next@devd-next\\n    Version: %s\\n    Scope: user\\n' "$(cat "${state}")"
    else echo 'No plugins installed.'; fi ;;
  "plugin update")
    ${doUpdate} ;;
  "plugin install")
    ${doInstall} ;;
esac
exit 0
`,
    { mode: 0o755 },
  );
}

const stateCalls = (env: Machine) =>
  readFileSync(env.claudeLog, "utf8").split("\n").filter(Boolean);

describe("install.sh after the marketplace re-add", () => {
  test(
    "installs the plugin when the remove cleared the installed entry",
    async () => {
      const env = machine(VERSION, smallBinary(VERSION));
      statefulStub(env, { removeClears: true });
      const res = await install(env, VERSION);
      expect(res.code).toBe(0);
      expect(stateCalls(env)).toContain("plugin install devd-next@devd-next");
      expect(readFileSync(join(env.root, "plugin-version"), "utf8").trim()).toBe(VERSION);
    },
    BUDGET_MS,
  );

  test(
    "updates, with no install call, when the plugin stays installed",
    async () => {
      const env = machine(VERSION, smallBinary(VERSION));
      statefulStub(env, { removeClears: false });
      const res = await install(env, VERSION);
      expect(res.code).toBe(0);
      expect(stateCalls(env)).toContain("plugin update devd-next@devd-next");
      expect(stateCalls(env)).not.toContain("plugin install devd-next@devd-next");
    },
    BUDGET_MS,
  );

  test(
    "exits non-zero and prints the CLI error when plugin update fails",
    async () => {
      const env = machine(VERSION, smallBinary(VERSION));
      statefulStub(env, { removeClears: false, updateFails: true });
      const res = await install(env, VERSION);
      expect(res.code).not.toBe(0);
      expect(res.output).toContain("stub update boom");
    },
    BUDGET_MS,
  );

  test(
    "exits non-zero and prints the CLI error when plugin install and update both fail",
    async () => {
      const env = machine(VERSION, smallBinary(VERSION));
      statefulStub(env, { removeClears: true, installFails: true });
      const res = await install(env, VERSION);
      expect(res.code).not.toBe(0);
      expect(res.output).toContain("stub install boom");
    },
    BUDGET_MS,
  );
});
