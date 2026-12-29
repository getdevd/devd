/** Pure helpers for the cloud-delete guard: parse gcloud words and card delete targets. */

type GcloudTrack = "ga" | "alpha" | "beta";

export interface ParsedGcloud {
  track: GcloudTrack;
  options: ReadonlyMap<string, string | true>;
  positionals: string[];
}

const VALUE_OPTIONS: ReadonlySet<string> = new Set([
  "project",
  "zone",
  "region",
  "account",
  "configuration",
  "format",
  "filter",
  "impersonate-service-account",
  "billing-project",
  "verbosity",
  "delete-disks",
  "keep-disks",
  "flags-file",
]);

/** Read one option at words[i]; returns the new index and stores the option. */
function readOption(
  words: readonly string[],
  i: number,
  options: Map<string, string | true>,
): number {
  const word = words[i] ?? "";
  if (!word.startsWith("--")) {
    options.set(word.slice(1), true);
    return i;
  }
  const eq = word.indexOf("=");
  if (eq >= 0) {
    options.set(word.slice(2, eq), word.slice(eq + 1));
    return i;
  }
  const name = word.slice(2);
  if (!VALUE_OPTIONS.has(name)) {
    options.set(name, true);
    return i;
  }
  options.set(name, words[i + 1] ?? "");
  return i + 1;
}

/** Split resolved gcloud words (program first) into track, options and positionals. */
export function parseGcloud(words: readonly string[]): ParsedGcloud {
  const options = new Map<string, string | true>();
  const rest: string[] = [];
  let optionsEnded = false;
  let beforeEnd = 0;
  for (let i = 1; i < words.length; i++) {
    const word = words[i] ?? "";
    if (optionsEnded) {
      rest.push(word);
    } else if (word === "--") {
      optionsEnded = true;
      beforeEnd = rest.length;
    } else if (word.length > 1 && word.startsWith("-")) {
      i = readOption(words, i, options);
    } else {
      rest.push(word);
    }
  }
  const first = optionsEnded && beforeEnd === 0 ? undefined : rest[0];
  if (first === "alpha" || first === "beta") {
    return { track: first, options, positionals: rest.slice(1) };
  }
  return { track: "ga", options, positionals: rest };
}

type CheckedGcloudCommand =
  | "instances-delete"
  | "disks-delete"
  | "snapshots-delete"
  | "images-delete";

export type GcloudClass =
  | { kind: "checked"; command: CheckedGcloudCommand; names: string[] }
  | { kind: "auto-delete" }
  | { kind: "unsupported-delete"; path: string }
  | { kind: "other" };

const CHECKED = new Map<string, CheckedGcloudCommand>([
  ["instances", "instances-delete"],
  ["disks", "disks-delete"],
  ["snapshots", "snapshots-delete"],
  ["images", "images-delete"],
]);

export function classifyGcloud(positionals: readonly string[]): GcloudClass {
  const [a, b, c] = positionals;
  const command = a === "compute" && c === "delete" ? CHECKED.get(b ?? "") : undefined;
  if (command !== undefined) {
    return { kind: "checked", command, names: positionals.slice(3) };
  }
  if (a === "compute" && b === "instances" && c === "set-disk-auto-delete") {
    return { kind: "auto-delete" };
  }
  const idx = positionals.slice(0, 4).indexOf("delete");
  if (idx >= 0) {
    return { kind: "unsupported-delete", path: positionals.slice(0, idx + 1).join(" ") };
  }
  return { kind: "other" };
}

type DeleteTargetKind = "gce-instance" | "gce-disk" | "gce-snapshot" | "gce-image";

export interface DeleteTarget {
  kind: DeleteTargetKind;
  name: string;
}

export type DeleteTargetsResult =
  | { ok: true; targets: DeleteTarget[] }
  | { ok: false; reason: string };

const HEADING = "## Delete targets";
const KINDS = new Map<string, DeleteTargetKind>([
  ["gce-instance", "gce-instance"],
  ["gce-disk", "gce-disk"],
  ["gce-snapshot", "gce-snapshot"],
  ["gce-image", "gce-image"],
]);
const GCE_NAME = /^[a-z]([-a-z0-9]*[a-z0-9])?$/;

function parseTargetLine(line: string): DeleteTarget | undefined {
  const m = /^- (\S+) (\S+) *$/.exec(line);
  const kind = KINDS.get(m?.[1] ?? "");
  const name = m?.[2] ?? "";
  if (kind === undefined || name.length > 63 || !GCE_NAME.test(name)) return undefined;
  return { kind, name };
}

interface ScanState {
  sections: number;
  inSection: boolean;
  inFence: boolean;
}

/** Handle one non-blank-section line; returns a bad line, or undefined. */
function scanLine(line: string, st: ScanState, targets: DeleteTarget[]): string | undefined {
  if (line.startsWith("```")) {
    st.inFence = !st.inFence;
  } else if (st.inFence) {
    return undefined;
  } else if (line === HEADING) {
    st.sections++;
    st.inSection = true;
  } else if (line.startsWith("## ")) {
    st.inSection = false;
  } else if (st.inSection && line.trim() !== "") {
    const target = parseTargetLine(line);
    if (target === undefined) return line.trimEnd();
    targets.push(target);
  }
  return undefined;
}

export function parseDeleteTargets(cardText: string): DeleteTargetsResult {
  const targets: DeleteTarget[] = [];
  const st: ScanState = { sections: 0, inSection: false, inFence: false };
  let firstBad: string | undefined;
  for (const raw of cardText.split("\n")) {
    const bad = scanLine(raw.endsWith("\r") ? raw.slice(0, -1) : raw, st, targets);
    firstBad ??= bad;
  }
  if (st.sections === 0) return { ok: false, reason: "no Delete targets section" };
  if (st.sections > 1) return { ok: false, reason: "more than one Delete targets section" };
  if (firstBad !== undefined) {
    return { ok: false, reason: `invalid Delete targets line: "${firstBad}"` };
  }
  if (targets.length === 0) return { ok: false, reason: "Delete targets section is empty" };
  return { ok: true, targets };
}

/** The entries of `needed` that match no entry of `targets` on kind and name. */
export function unlisted(
  targets: readonly DeleteTarget[],
  needed: readonly DeleteTarget[],
): DeleteTarget[] {
  const out: DeleteTarget[] = [];
  for (const n of needed) {
    const listed = targets.some((t) => t.kind === n.kind && t.name === n.name);
    const seen = out.some((o) => o.kind === n.kind && o.name === n.name);
    if (!listed && !seen) out.push({ kind: n.kind, name: n.name });
  }
  return out;
}
