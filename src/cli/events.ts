import { join } from "node:path";
import type { ParseArgsOptionsConfig } from "node:util";
import { z } from "zod";
import { describeConfigError, devdHome, loadConfig } from "../core/config.ts";
import { groupErrors } from "../core/error-groups.ts";
import { err, ok, type Result } from "../core/result.ts";
import { describeStoreError, EventKind, Store } from "../core/store.ts";
import { parseFlags } from "./args.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK } from "./deps.ts";

const USAGE = `usage: devd events --kind <kind> --since <dur> [--until <dur>] [--count] [--json] [--group]

Reads store events of one kind, newest first. Writes nothing.
  --kind <kind>   the event kind, such as tick.error
  --since <dur>   window start: <n>m or <n>h before now, at least 1
  --until <dur>   window end, same form (default 0m); less than --since
  --count         print one integer: the number of events in the window
  --group         print each distinct error text with its count, most frequent first
                  (tick.error only)
  --json          print an array of {id, kind, at, payload}
The window holds events from now - since up to, not including, now - until.
`;

const OPTIONS: ParseArgsOptionsConfig = {
  kind: { type: "string" },
  since: { type: "string" },
  until: { type: "string" },
  count: { type: "boolean" },
  group: { type: "boolean" },
  json: { type: "boolean" },
};
const Flags = z.strictObject({
  kind: z.string().optional(),
  since: z.string().optional(),
  until: z.string().optional(),
  count: z.boolean().optional(),
  group: z.boolean().optional(),
  json: z.boolean().optional(),
});

/** `<n>m` or `<n>h` in milliseconds, or null when the text is neither. */
function durationMs(text: string): number | null {
  const m = /^(\d+)([mh])$/.exec(text);
  if (m === null) return null;
  const n = Number(m[1]) * (m[2] === "h" ? 3_600_000 : 60_000);
  return Number.isSafeInteger(n) ? n : null;
}

/** The fields `tick.error` always shows; a missing one is null. */
const TICK_ERROR_FIELDS: readonly string[] = ["project", "card", "stage", "error"];

function payloadOf(kind: string, data: string): Record<string, unknown> {
  let json: unknown;
  try {
    json = JSON.parse(data);
  } catch {
    json = null;
  }
  const parsed = z.record(z.string(), z.unknown()).safeParse(json);
  const object = parsed.success ? parsed.data : {};
  if (kind !== "tick.error") return object;
  return { ...Object.fromEntries(TICK_ERROR_FIELDS.map((f) => [f, null])), ...object };
}

/** The window as [from, to) in epoch ms, or the text of what is wrong with the flags. */
function windowOf(
  v: z.infer<typeof Flags>,
  now: number,
): Result<{ kind: string; from: number; to: number }, string> {
  if (v.kind === undefined) return err("--kind is required");
  if (!EventKind.safeParse(v.kind).success) return err(`--kind "${v.kind}" is not an event kind`);
  if (v.since === undefined) return err("--since is required");
  const sinceMs = durationMs(v.since);
  if (sinceMs === null || sinceMs <= 0) {
    return err(`--since takes <n>m or <n>h with n at least 1, not "${v.since}"`);
  }
  const untilMs = durationMs(v.until ?? "0m");
  if (untilMs === null) return err(`--until takes <n>m or <n>h, not "${v.until}"`);
  if (untilMs >= sinceMs) return err(`--until ${v.until} must be less than --since ${v.since}`);
  return ok({ kind: v.kind, from: now - sinceMs, to: now - untilMs });
}

/** `devd events`: store events of one kind in a time window, read only. */
export function eventsCommand(args: readonly string[], deps: CliDeps): number {
  const fail = (text: string) => {
    deps.err(`devd events: ${text}\n${USAGE}`);
    return EXIT_FAIL;
  };
  const flags = parseFlags(args, OPTIONS, Flags);
  if (!flags.ok) return fail(flags.error);
  const now = deps.clock.now();
  const window = windowOf(flags.value, now);
  if (!window.ok) return fail(window.error);
  const { kind, from, to } = window.value;
  if (flags.value.group === true && kind !== "tick.error")
    return fail("--group needs --kind tick.error");

  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  if (!config.ok) {
    deps.err(`${describeConfigError(config.error)}\n`);
    return EXIT_FAIL;
  }
  const store = Store.openIn(home, config.value, deps.clock);
  if (!store.ok) {
    deps.err(`devd events: ${describeStoreError(store.error)}\n`);
    return EXIT_FAIL;
  }
  let rows: ReturnType<Store["rawEventsOfKind"]>;
  try {
    rows = store.value.rawEventsOfKind(kind);
  } finally {
    store.value.close();
  }
  const inWindow = rows
    .filter((r) => r.at >= from && r.at < to)
    .sort((a, b) => b.at - a.at || b.id - a.id);
  if (flags.value.group === true) {
    const texts = inWindow.map((r) => {
      const error = payloadOf(kind, r.data).error;
      return typeof error === "string" ? error : "(no text)";
    });
    deps.out(
      groupErrors(texts)
        .map((g) => `${g.count}\t${g.error}\n`)
        .join(""),
    );
  } else if (flags.value.count === true) {
    deps.out(`${inWindow.length}\n`);
  } else if (flags.value.json === true) {
    const body = inWindow.map((r) => ({
      id: r.id,
      kind,
      at: r.at,
      payload: payloadOf(kind, r.data),
    }));
    deps.out(`${JSON.stringify(body)}\n`);
  } else {
    deps.out(
      inWindow.map((r) => `#${r.id} ${new Date(r.at).toISOString()} ${kind} ${r.data}\n`).join(""),
    );
  }
  return EXIT_OK;
}
