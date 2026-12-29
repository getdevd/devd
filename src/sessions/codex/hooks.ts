// devd-temp-allow: atomic publication requires a staging directory on the Codex home filesystem.
import { linkSync, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { err, ok, type Result } from "../../core/result.ts";
import { type RunDeps, run } from "../../core/run.ts";
import { sessionBaseEnv } from "../runner.ts";

const events = {
  PreToolUse: "codex-pre-tool",
  SessionStart: "codex-session-start",
  UserPromptSubmit: "codex-prompt-submit",
  Stop: "codex-stop",
};

const manifest = {
  hooks: Object.fromEntries(
    Object.entries(events).map(([event, verb]) => [
      event,
      [{ hooks: [{ type: "command", command: `devd hook ${verb}`, timeout: 15 }] }],
    ]),
  ),
};

const hookInfo = z.object({
  eventName: z.string(),
  command: z.string().optional(),
  enabled: z.boolean(),
  trustStatus: z.string(),
  sourcePath: z.string(),
  matcher: z.string().nullable(),
  async: z.boolean().optional(),
});
const listedHooks = z.object({
  id: z.literal(2),
  result: z.object({
    data: z.array(z.object({ hooks: z.array(hookInfo), errors: z.array(z.unknown()) })).length(1),
  }),
});

/** The reply line to the list request: the server may print other lines first. */
function listReply(stdout: string): string {
  return stdout.split("\n").find((line) => line.includes('"id":2')) ?? "";
}

export async function trustedCodexHooks(
  home: string,
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
  deps: RunDeps,
  exec = run,
): Promise<boolean> {
  const result = await exec(
    {
      cmd: "codex",
      args: ["--enable", "hooks", "app-server"],
      stdin: `${[
        { id: 1, method: "initialize", params: { clientInfo: { name: "devd", version: "1" } } },
        { method: "initialized" },
        { id: 2, method: "hooks/list", params: { cwds: [cwd] } },
      ]
        .map((value) => JSON.stringify(value))
        .join("\n")}\n`,
      // The server answers only while its input is open; the reply to id 2 ends it.
      stdinOpenUntil: '"id":2',
      cwd,
      env: { ...sessionBaseEnv(env), CODEX_HOME: home },
      purpose: "session: check trusted Codex worker hooks",
      timeoutMs: 5000,
    },
    deps,
  );
  if (!result.ok || result.value.timedOut || result.value.truncated) return false;
  try {
    const group = listedHooks.parse(JSON.parse(listReply(result.value.stdout))).result.data[0];
    if (!group || group.errors.length) return false;
    const trusted = group.hooks.filter((h) => h.enabled && h.trustStatus === "trusted");
    if (trusted.length !== Object.keys(events).length) return false;
    return Object.entries(events).every(([name, verb]) =>
      trusted.some(
        (h) =>
          !h.async &&
          !h.matcher &&
          h.sourcePath === join(home, "hooks.json") &&
          h.eventName === name[0]?.toLowerCase() + name.slice(1) &&
          h.command === `devd hook ${verb}`,
      ),
    );
  } catch {
    return false;
  }
}

/** Install a fresh manifest or confirm the worker's existing copy without replacing it. */
export function prepareCodexHooks(home: string): Result<void, string> {
  const path = join(home, "hooks.json");
  try {
    const directory = lstatSync(home);
    const uid = process.getuid?.();
    if (!directory.isDirectory() || directory.uid !== uid || (directory.mode & 0o022) !== 0)
      return err(
        "the Codex home must be a worker-owned directory without group or public write access",
      );
    if (lstatSync(path, { throwIfNoEntry: false }) === undefined) install(path, home);
    const file = lstatSync(path);
    if (!file.isFile() || file.uid !== uid || (file.mode & 0o022) !== 0 || file.size > 16_384)
      return err("hooks.json must be a regular worker-owned devd manifest");
    const existing: unknown = JSON.parse(readFileSync(path, "utf8"));
    return isDeepStrictEqual(existing, manifest)
      ? ok(undefined)
      : err("hooks.json differs from the devd manifest; configure a dedicated Codex home");
  } catch {
    return err("could not install or validate hooks.json in the worker's Codex home");
  }
}

function install(path: string, home: string): void {
  // devd-temp-allow: hard-link publication must stay on the same filesystem.
  const temp = mkdtempSync(join(home, ".devd-hooks-"));
  try {
    const source = join(temp, "hooks.json");
    writeFileSync(source, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
    // Publish only a complete file. A concurrent installer or operator's file wins.
    try {
      linkSync(source, path);
    } catch (e) {
      if (!(e instanceof Error && "code" in e && e.code === "EEXIST")) throw e;
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
