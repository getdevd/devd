import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { devdHome } from "./config.ts";
import type { Result } from "./result.ts";
import { err, ok } from "./result.ts";

/**
 * A kit is the list of test resources that agents can already reach in one product environment.
 * It is one JSON file under the devd home, written only by devd commands. It holds no secret.
 */
export type KitResource = {
  readonly name: string;
  readonly aliases: readonly string[];
  /** One shell command that exits 0 when the machine reaches the resource; empty for a grant with no check. */
  readonly check: string;
  /** One line that tells an agent how to read the resource. */
  readonly use: string;
  /** A spend limit and where it is enforced, or `no spend`. */
  readonly cap: string;
};

export type Kit = {
  readonly environment: string;
  readonly resources: readonly KitResource[];
};

/** The file of a kit. */
export const kitPath = (env: Readonly<Record<string, string | undefined>>, kit: string): string =>
  join(devdHome(env), "kits", `${kit}.json`);

const Text = z.string();

const Entry = z.strictObject({
  name: Text.min(1),
  aliases: z.array(Text.min(1)).default([]),
  check: Text.default(""),
  use: Text.default(""),
  cap: Text.default(""),
});

const KitFile = z.strictObject({ environment: Text, resources: z.array(z.unknown()) });

const TEXT_FIELDS: readonly string[] = ["check", "use", "cap"];

/** The first problem of a parsed entry, named by entry and field. */
function entryError(raw: unknown, index: number, seen: Set<string>): string | KitResource {
  const label = `entry ${index + 1}`;
  const looked = z.record(z.string(), z.unknown()).safeParse(raw);
  const rec = looked.success ? looked.data : {};
  if (typeof rec.name !== "string" || rec.name === "") return `${label}: field name is required`;
  const at = `entry ${rec.name}`;
  for (const f of TEXT_FIELDS)
    if (rec[f] !== undefined && typeof rec[f] !== "string")
      return `${at}: field ${f} must be a string`;
  if (rec.aliases !== undefined && !Array.isArray(rec.aliases))
    return `${at}: field aliases must be a list`;
  const parsed = Entry.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return `${at}: field ${String(issue?.path[0] ?? "?")} ${issue?.message ?? "is invalid"}`;
  }
  if (seen.has(parsed.data.name)) return `${at}: field name is used twice`;
  seen.add(parsed.data.name);
  return parsed.data;
}

/** Reads kit text in the format above; the error names the entry and the field. */
function parseKit(text: string): Result<Kit, string> {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return err("the kit is not JSON");
  }
  const file = KitFile.safeParse(json);
  if (!file.success) return err("the kit needs the fields environment and resources");
  const seen = new Set<string>();
  const resources: KitResource[] = [];
  for (const [i, raw] of file.data.resources.entries()) {
    const entry = entryError(raw, i, seen);
    if (typeof entry === "string") return err(entry);
    resources.push(entry);
  }
  return ok({ environment: file.data.environment, resources });
}

/** The kit of a name; null when it has no file. */
export function loadKit(
  env: Readonly<Record<string, string | undefined>>,
  kit: string,
): Result<Kit | null, string> {
  const path = kitPath(env, kit);
  if (!existsSync(path)) return ok(null);
  const parsed = parseKit(readFileSync(path, "utf8"));
  return parsed.ok ? parsed : err(`kit ${kit}: ${parsed.error}`);
}

/** The bytes of a kit; the same call gives the same bytes. */
const kitText = (k: Kit): string => `${JSON.stringify(k, null, 2)}\n`;

function writeKit(env: Readonly<Record<string, string | undefined>>, name: string, k: Kit): void {
  const path = kitPath(env, name);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, kitText(k));
  renameSync(tmp, path);
}

/** Makes an empty kit file when the kit has none. True when it wrote one. */
export function ensureKit(
  env: Readonly<Record<string, string | undefined>>,
  name: string,
): boolean {
  if (existsSync(kitPath(env, name))) return false;
  writeKit(env, name, { environment: name, resources: [] });
  return true;
}

/** Adds or replaces entries by `name`; every other entry stays. Nothing is written on an error. */
export function importKit(
  env: Readonly<Record<string, string | undefined>>,
  name: string,
  fileText: string,
): Result<number, string> {
  const incoming = parseKit(fileText);
  if (!incoming.ok) return incoming;
  const old = loadKit(env, name);
  if (!old.ok) return old;
  const base: Kit = old.value ?? { environment: incoming.value.environment, resources: [] };
  const by = new Map(base.resources.map((r) => [r.name, r]));
  for (const r of incoming.value.resources) by.set(r.name, r);
  writeKit(env, name, { environment: base.environment, resources: [...by.values()] });
  return ok(incoming.value.resources.length);
}

/** The entry that a name or an alias points to. */
export const findResource = (k: Kit, key: string): KitResource | undefined =>
  k.resources.find((r) => r.name === key || r.aliases.includes(key));

/** Adds a granted resource with this name when the kit has none by that name or alias. */
export function grantResource(
  env: Readonly<Record<string, string | undefined>>,
  name: string,
  resource: string,
  check: string,
): void {
  const loaded = loadKit(env, name);
  if (!loaded.ok) return;
  const k = loaded.value ?? { environment: name, resources: [] };
  if (findResource(k, resource) !== undefined) return;
  writeKit(env, name, {
    environment: k.environment,
    resources: [...k.resources, { name: resource, aliases: [], check, use: "", cap: "" }],
  });
}
