import { join } from "node:path";
import { z } from "zod";
import { devdHome, loadConfig } from "../core/config.ts";
import { Store } from "../core/store.ts";
import { hashSessionSecret, SESSION_SECRET_VARIABLE } from "../sessions/secret.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./deps.ts";

import { promptHook, stopHook } from "./hook-messages.ts";

const Identity = z.object({ session_id: z.uuid() });
const CodexHookEvent = z.discriminatedUnion("hook_event_name", [
  Identity.extend({ hook_event_name: z.literal("SessionStart") }),
  Identity.extend({
    hook_event_name: z.literal("UserPromptSubmit"),
    cwd: z.string().min(1),
    prompt: z.string(),
  }),
  Identity.extend({ hook_event_name: z.literal("Stop") }),
]);
type CodexHookEvent = z.infer<typeof CodexHookEvent>;
const BIND_TIMEOUT_MS = 10_000;
const BIND_POLL_MS = 100;

function parseEvent(raw: string): CodexHookEvent | null {
  try {
    const input = CodexHookEvent.safeParse(JSON.parse(raw));
    return input.success ? input.data : null;
  } catch {
    return null;
  }
}

/** Checks Codex's native identity before forwarding an event to devd. */
export async function codexHook(
  event: CodexHookEvent["hook_event_name"],
  deps: CliDeps,
): Promise<number> {
  const id = deps.env.DEVD_SESSION_ID;
  const secret = deps.env[SESSION_SECRET_VARIABLE];
  if (!id || !secret) return EXIT_FAIL;
  const input = parseEvent(await deps.readStdin());
  if (input === null || input.hook_event_name !== event) return EXIT_USAGE;
  if (!(await bindEvent(input, deps, id, hashSessionSecret(secret)))) return EXIT_FAIL;
  if (input.hook_event_name === "Stop") await stopHook(deps);
  if (input.hook_event_name === "UserPromptSubmit") {
    // The common prompt path compares devd IDs for owner prompts and first-prompt suppression.
    await promptHook({
      ...deps,
      readStdin: async () => JSON.stringify({ ...input, session_id: id }),
    });
  }
  return EXIT_OK;
}

async function bindEvent(input: CodexHookEvent, deps: CliDeps, id: string, hash: string) {
  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  const path = (config.ok ? config.value.db_path : undefined) ?? join(home, "devd.db");
  const opened = Store.openAt(path, config.ok ? config.value : undefined, deps.clock);
  if (!opened.ok) return false;
  const store = opened.value;
  try {
    if (input.hook_event_name !== "SessionStart")
      return (
        store.getSession(id)?.native_session_id === input.session_id &&
        store.bindNativeSession(id, input.session_id, hash)
      );
    return await bindStart(store, deps, id, input.session_id, hash);
  } finally {
    store.close();
  }
}

async function bindStart(store: Store, deps: CliDeps, id: string, nativeId: string, hash: string) {
  const deadline = deps.clock.now() + BIND_TIMEOUT_MS;
  while (true) {
    if (store.bindNativeSession(id, nativeId, hash, true)) return true;
    const row = store.getSession(id);
    if (row?.native_session_id !== undefined && row.native_session_id !== nativeId) break;
    if (deps.clock.now() >= deadline) break;
    await deps.clock.sleep(BIND_POLL_MS);
  }
  deps.err("devd: could not bind the Codex session to the current worker attempt\n");
  return false;
}
