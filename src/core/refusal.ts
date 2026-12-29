/**
 * What clears a refusal, of one kind: `self` (devd applies it), `card-edit` (with the exact edit),
 * `config` (with the exact command) or `none`. An edit or a command is never empty.
 */
export type Remedy =
  | { readonly kind: "self" | "none" }
  | { readonly kind: "card-edit" | "config"; readonly text: string };

export const NONE: Remedy = { kind: "none" };
export const cardEdit = (text: string): Remedy => ({ kind: "card-edit", text });
export const configCommand = (text: string): Remedy => ({ kind: "config", text });

/** What a table row says about one refusal code: its cause, its remedy, what is valid, the next command. */
export type RefusalEntry = {
  /** The cause code; one text for one cause, e.g. `review.no-verify-pass`. */
  readonly cause: string;
  readonly remedy: Remedy | ((at: RefusalAt) => Remedy);
  readonly valid: string;
  readonly next: string | ((at: RefusalAt) => string);
};

/** What a `next` text may name. */
export type RefusalAt = { readonly card?: string };

/** A refusal that says what failed, what is valid and what to run next. */
export type Refusal<C extends string = string> = {
  readonly code: C;
  readonly cause: string;
  readonly remedy: Remedy;
  readonly detail: string;
  readonly valid: string;
  readonly next: string;
};

/**
 * Builds a refusal from a command's table. A missing row fails `tsc`; a blank `valid` or
 * `next` throws, so an empty row fails loudly.
 */
export function refusal<C extends string>(
  table: Readonly<Record<C, RefusalEntry>>,
  code: C,
  detail: string,
  at: RefusalAt,
): Refusal<C> {
  const entry = table[code];
  const next = typeof entry.next === "function" ? entry.next(at) : entry.next;
  const remedy = typeof entry.remedy === "function" ? entry.remedy(at) : entry.remedy;
  return typedRefusal(code, entry.cause, remedy, detail, entry.valid, next);
}

/**
 * Builds a refusal of one site that has no table. A blank cause, `valid` or `next` throws, and so
 * does a `card-edit` or `config` remedy with nothing to run.
 */
export function typedRefusal<C extends string>(
  code: C,
  cause: string,
  remedy: Remedy,
  detail: string,
  valid: string,
  next: string,
): Refusal<C> {
  if (valid.trim() === "" || next.trim() === "")
    throw new Error(`refusal ${code} has an empty valid or next text`);
  if (cause.trim() === "") throw new Error(`refusal ${code} has no cause code`);
  if ("text" in remedy && remedy.text.trim() === "")
    throw new Error(`refusal ${code} has a ${remedy.kind} remedy with nothing to run`);
  return { code, cause, remedy, detail, valid, next };
}

/** `<code>: <detail>. Valid: <valid>. Next: <next>`, with one period after the detail. */
export function formatRefusal(r: Refusal): string {
  const detail = r.detail.endsWith(".") ? r.detail.slice(0, -1) : r.detail;
  return `${r.code}: ${detail}. Valid: ${r.valid}. Next: ${r.next}`;
}
