import { readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describeConfigError, devdHome, loadConfig, validateConfig } from "../core/config.ts";
import { describeStoreError, Store } from "../core/store.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./deps.ts";

const USAGE = `usage: devd capture [on|off]

Without an argument, prints whether HQ stores the text of owner prompts and how many rows it
holds. "on" and "off" set owner_prompt_capture in HQ's config. Runs on HQ only. With capture
off, a prompt leaves an event with no text and no row.
`;

/** HQ's store, or the refusal text. A worker (a config with an `hq` block) is refused. */
export function openHqStore(
  deps: CliDeps,
  command: string,
): { readonly store: Store; readonly home: string } | string {
  if (deps.env.DEVD_ROLE === "engineer")
    return `devd ${command}: refused: an Engineer session cannot run this`;
  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  if (!config.ok) return `devd ${command}: ${describeConfigError(config.error)}`;
  if (config.value.hq !== undefined)
    return `devd ${command}: refused: this machine is a worker; run it on HQ`;
  const opened = Store.openIn(home, config.value, deps.clock);
  if (!opened.ok) return `devd ${command}: ${describeStoreError(opened.error)}`;
  return { store: opened.value, home };
}

/** Sets `owner_prompt_capture` in the config file; a string is the failure. */
function writeCapture(home: string, value: boolean): string | null {
  const file = join(home, "config.json");
  let raw: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
      return `${file}: not a JSON object`;
    raw = { ...parsed };
  } catch (e) {
    if (!(e instanceof Error && "code" in e && e.code === "ENOENT"))
      return `${file}: cannot read: ${e instanceof Error ? e.message : String(e)}`;
  }
  const edited = { ...raw, owner_prompt_capture: value };
  const checked = validateConfig(file, edited);
  if (!checked.ok) return describeConfigError(checked.error);
  let mode = 0o600;
  try {
    mode = statSync(file).mode & 0o777;
  } catch {
    // A new file keeps the default mode.
  }
  const temp = `${file}.tmp-${process.pid}`;
  writeFileSync(temp, `${JSON.stringify(edited, null, 2)}\n`, { mode, flag: "w" });
  renameSync(temp, file);
  return null;
}

/** `devd capture [on|off]`. */
export function captureCommand(args: readonly string[], deps: CliDeps): number {
  const [word, ...extra] = args;
  if (extra.length > 0 || (word !== undefined && word !== "on" && word !== "off")) {
    deps.err(`devd capture: expected on or off\n${USAGE}`);
    return EXIT_USAGE;
  }
  const opened = openHqStore(deps, "capture");
  if (typeof opened === "string") {
    deps.err(`${opened}\n`);
    return EXIT_FAIL;
  }
  try {
    if (word !== undefined) {
      const failed = writeCapture(opened.home, word === "on");
      if (failed !== null) {
        deps.err(`devd capture: ${failed}\n`);
        return EXIT_FAIL;
      }
    }
    const config = loadConfig(join(opened.home, "config.json"));
    const on = config.ok ? (config.value.owner_prompt_capture ?? true) : false;
    deps.out(`capture ${on ? "on" : "off"}, ${opened.store.countOwnerPrompts()} rows\n`);
    return EXIT_OK;
  } finally {
    opened.store.close();
  }
}
