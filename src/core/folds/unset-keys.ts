import { decodeWith, type FoldDef, isString, setOf } from "../fold-state.parser.ts";

const LEGACY_REPORT = /^connection "(.+)": the API key variable .+ is not set$/;

/**
 * The connection an event names. A `tick.error` from before the `connection` field was
 * stored is read from its text.
 */
function connectionOf(data: Readonly<Record<string, unknown>>): string | null {
  if (typeof data.connection === "string") return data.connection;
  if (typeof data.error !== "string") return null;
  return LEGACY_REPORT.exec(data.error)?.[1] ?? null;
}

/** The connections with an open unset-key episode: reported and not cleared since. */
export const unsetKeysFold: FoldDef<Set<string>> = {
  name: "unset-keys",
  version: 1,
  kinds: ["tick.error", "tick.key-clear"],
  init: () => new Set(),
  step(open, e) {
    const connection = connectionOf(e.data);
    if (connection === null) return;
    if (e.kind === "tick.key-clear") open.delete(connection);
    else open.add(connection);
  },
  encode: (open) => open,
  decode: decodeWith("unset-keys", setOf(isString)),
};
