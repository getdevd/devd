/**
 * A trial evidence bundle: one JSON file per part and a manifest with the sha256 of each
 * part file. It detects edits to the parts and records a claimed machine name. It is not
 * a signature and does not prove where the bundle came from.
 */
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";

const NAME = /^[a-z][a-z0-9_]*$/;

export type BundleResult = { ok: true } | { ok: false; reason: string };

function goodName(name: string): boolean {
  return NAME.test(name) && name !== "manifest";
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function real(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

export function writeBundle(
  dir: string,
  bundle: { machine: string; parts: Record<string, unknown> },
): void {
  const files: Record<string, string> = {};
  for (const [name, value] of Object.entries(bundle.parts)) {
    if (!goodName(name)) throw new Error("bad part name");
    let text: string | undefined;
    try {
      text = JSON.stringify(value);
    } catch {
      text = undefined;
    }
    if (text === undefined) throw new Error("bad part value");
    files[name] = `${text}\n`;
  }
  const target = resolve(dir);
  const devd = real(join(process.env.HOME ?? homedir(), ".devd"));
  const where = real(target);
  if (
    where === devd ||
    where.startsWith(devd + sep) ||
    target === devd ||
    target.startsWith(devd + sep)
  ) {
    throw new Error("refused: bundle path is inside $HOME/.devd");
  }
  if (existsSync(target) && readdirSync(target).length > 0) throw new Error("dir not empty");
  mkdirSync(target, { recursive: true });
  const hashes: Record<string, string> = {};
  for (const [name, text] of Object.entries(files)) {
    writeFileSync(join(target, `${name}.json`), text);
    hashes[name] = sha256(Buffer.from(text));
  }
  writeFileSync(
    join(target, "manifest.json"),
    `${JSON.stringify({ machine: bundle.machine, parts: hashes })}\n`,
  );
}

type Manifest = { machine: string; parts: [string, string][] };

/** Parse manifest text; null when it is not a well-formed manifest. */
function parseManifest(raw: string): Manifest | null {
  let m: unknown;
  try {
    m = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof m !== "object" || m === null || !("machine" in m) || !("parts" in m)) return null;
  const { machine, parts } = m;
  if (typeof machine !== "string") return null;
  if (typeof parts !== "object" || parts === null || Array.isArray(parts)) return null;
  const list: [string, string][] = [];
  for (const [name, hash] of Object.entries(parts)) {
    if (!goodName(name) || typeof hash !== "string") return null;
    list.push([name, hash]);
  }
  return { machine, parts: list };
}

function checkParts(dir: string, parts: [string, string][]): BundleResult {
  for (const [name, hash] of parts) {
    let bytes: Buffer;
    try {
      bytes = readFileSync(join(dir, `${name}.json`));
    } catch {
      return { ok: false, reason: "missing part" };
    }
    if (sha256(bytes) !== hash) return { ok: false, reason: "hash mismatch" };
  }
  const known = new Set(["manifest.json", ...parts.map(([n]) => `${n}.json`)]);
  if (readdirSync(dir).some((entry) => !known.has(entry))) {
    return { ok: false, reason: "extra part" };
  }
  return { ok: true };
}

export function verifyBundle(dir: string, expectedMachine: string): BundleResult {
  let raw: string;
  try {
    raw = readFileSync(join(dir, "manifest.json"), "utf8");
  } catch {
    return { ok: false, reason: "missing manifest" };
  }
  const manifest = parseManifest(raw);
  if (!manifest) return { ok: false, reason: "bad manifest" };
  if (manifest.machine !== expectedMachine) return { ok: false, reason: "machine mismatch" };
  return checkParts(dir, manifest.parts);
}
