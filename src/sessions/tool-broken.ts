import { addOwnerNeed, closeOwnerNeed, unmetOwnerNeeds } from "../core/owner-need.ts";
import type { Store } from "../core/store.ts";
import { type BrokenTools, type Presence, TOOLS, type Tool } from "./machine.ts";

const TOOL_BROKEN_EVENT = "machine.tool-broken";

/** The id the owner needs of broken tools carry in place of a card. */
const NEED_CARD = "machine-tools";

const resourceOf = (tool: string, host: string): string => `${tool}@${host}`;

/** Records the event and the owner need of a tool that is broken on `host`. */
function recordBroken(store: Store, host: string, tool: Tool, why: string): void {
  store.appendEvent(TOOL_BROKEN_EVENT, { tool, host, detail: why });
  addOwnerNeed(store, {
    card: NEED_CARD,
    what: `${tool} on ${host} hangs or fails (${why}); devd starts no session there until it works. Repair or reinstall ${tool} on ${host}.`,
    env: null,
    machine: host,
    project: null,
    by: "devd",
    kind: "human-action",
    resource: resourceOf(tool, host),
  });
}

/**
 * Keeps the store in step with one tool report of `host`. The first broken result of a tool
 * records one `machine.tool-broken` event and one owner need; while that need is open a repeat
 * adds nothing. A tool that passes again closes its need and records no event. A broken codex
 * that the config does not use (`codexNeeded` false) records nothing.
 */
export function trackBrokenTools(
  store: Store,
  host: string,
  tools: Readonly<Record<Tool, Presence>>,
  broken: BrokenTools,
  codexNeeded = true,
): void {
  store.atomicallyNow(() => {
    const open = unmetOwnerNeeds(store).filter((n) => n.card === NEED_CARD);
    for (const tool of TOOLS) {
      const need = open.find((n) => n.resource === resourceOf(tool, host));
      if (tools[tool] === "broken" && need === undefined && (tool !== "codex" || codexNeeded))
        recordBroken(store, host, tool, broken[tool] ?? `${tool} --version failed`);
      if (tools[tool] === "found" && need !== undefined)
        closeOwnerNeed(store, need.id, "devd", `${tool} passes again`);
    }
  });
}
