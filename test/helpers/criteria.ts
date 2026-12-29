const KINDS = ["unit", "pre-merge", "post-merge", "post-deploy", "e2e"];
const TAG = /^\s*\\*\[([A-Za-z0-9 ,-]+?)\\*\]\s*/;
const FIELD = /\b(host|actor|output|repo|tools):[ \t]*([\w./~@-]+(?:, ?[\w-]+)*)/;
const RUN = /\brun:[ \t]*(`[^`\n]*`)/;

/** The kind a list of old-style tags names: pre-merge and post-merge win, else the first known. */
function kindOf(tags: readonly string[]): string {
  const names = tags.flatMap((t) => t.split(",").map((n) => n.trim().toLowerCase()));
  for (const first of ["pre-merge", "post-merge"]) if (names.includes(first)) return first;
  return names.find((n) => KINDS.includes(n)) ?? "pre-merge";
}

/**
 * One criterion record from an old-style criterion text: its leading tags set the kind, a
 * post-deploy or e2e one gets an actor, a host and an output, and `label: value` continuation
 * lines give the optional fields. The continuation lines stay in the assert, unread.
 */
export function criterionRecord(n: number, text: string): string {
  const [first = "", ...more] = text.split("\n");
  const tags: string[] = [];
  let rest = first;
  for (let m = TAG.exec(rest); m !== null; m = TAG.exec(rest)) {
    tags.push(m[1] ?? "");
    rest = rest.slice(m[0].length);
  }
  const kind = kindOf(tags);
  const fields = new Map<string, string>();
  for (const line of [first, ...more])
    for (const m of line.matchAll(new RegExp(FIELD, "g")))
      if (!fields.has(m[1] ?? "")) fields.set(m[1] ?? "", m[2] ?? "");
  const run = RUN.exec([first, ...more].join("\n"))?.[1];
  const live = kind === "post-deploy" || kind === "e2e";
  const parts = [`C${n}`, `kind: ${kind}`, ...optionalParts(fields, live, run), `assert: ${rest}`];
  return [parts.join(" | "), ...more].join("\n");
}

/** The optional fields of a record, in the order of the form. */
function optionalParts(
  fields: ReadonlyMap<string, string>,
  live: boolean,
  run: string | undefined,
): string[] {
  const field = (name: string, fallback: string | null): string[] => {
    const value = fields.get(name) ?? (live ? fallback : null);
    return value === null ? [] : [`${name}: ${value}`];
  };
  return [
    ...field("actor", "verifier"),
    ...field("host", "hq"),
    ...field("repo", null),
    ...field("tools", null),
    ...(run === undefined ? [] : [`run: ${run}`]),
    ...field("output", "/var/proofs/out.txt"),
  ];
}
