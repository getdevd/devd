import { existsSync, readFileSync } from "node:fs";

/** The records of `kind` in the JSON-lines log at `path`, in order; none when it is absent. */
export function logRecords(path: string, kind: string): Record<string, unknown>[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l): Record<string, unknown> => JSON.parse(l))
    .filter((r) => r.kind === kind);
}
