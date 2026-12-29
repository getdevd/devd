import { z } from "zod";

/** Branded ids: ids from different systems cannot be mixed up at compile time. */
export const CardId = z.string().min(1).brand<"CardId">();
export type CardId = z.infer<typeof CardId>;

export const LinearId = z
  .string()
  .regex(/^[A-Z][A-Z0-9]*-\d+$/, "a Linear id looks like TEAM-123")
  .brand<"LinearId">();
export type LinearId = z.infer<typeof LinearId>;

/** The namespace of cards of an id that no evidence could place (history only). */
export const UNRESOLVED_NAMESPACE = "unresolved";
const NAMESPACE = /^[a-z0-9][a-z0-9-]*$/;
export const MAX_NAMESPACE_LENGTH = 40;

/** True for a namespace that a config may hold: lower case, digits and `-`, at most 40 characters. */
export function isNamespace(value: string): boolean {
  return NAMESPACE.test(value) && value.length <= MAX_NAMESPACE_LENGTH;
}

/**
 * A card's identity in devd: `<namespace>_<id>`, for example `ws_ABC-4`.
 * The namespace is the workspace of a Linear connection (`file-<name>` for a file connection),
 * so two workspaces that share a team key never share a card. `_` is the separator because a
 * key is also a file name, a git branch name and part of a session name.
 */
export const CardKey = z
  .string()
  .superRefine((value, ctx) => {
    if (parseCardKey(value) === null)
      ctx.addIssue({ code: "custom", message: "a card key looks like <namespace>_<ID>" });
  })
  .brand<"CardKey">();
export type CardKey = z.infer<typeof CardKey>;

const StoredKey = z.string().brand<"CardKey">();

/**
 * A card value read from the store, a session or a CLI argument, typed as a key. It never throws:
 * a stored card is a key, and a legacy bare id (kept while the bare-id compatibility is on) passes
 * through as it is. Use `cardKey` to build a key from its parts.
 */
export function storedKey(card: string): CardKey {
  const strict = CardKey.safeParse(card);
  return strict.success ? strict.data : StoredKey.parse(card);
}

/** Builds a key. Throws when the parts cannot form a key that `parseCardKey` gives back. */
export function cardKey(namespace: string, id: string): CardKey {
  const key = `${namespace}_${id}`;
  if (parseCardKey(key)?.namespace !== namespace) throw new Error(`not a card key: ${key}`);
  return CardKey.parse(key);
}

/**
 * Splits a key at its first `_`. A routable key's id is a Linear id. Under the `unresolved`
 * namespace the id may be any non-empty legacy value.
 */
export function parseCardKey(key: string): { namespace: string; id: string } | null {
  const at = key.indexOf("_");
  if (at < 1) return null;
  const namespace = key.slice(0, at);
  const id = key.slice(at + 1);
  if (!isNamespace(namespace) || id === "") return null;
  if (namespace === UNRESOLVED_NAMESPACE) return { namespace, id };
  return LinearId.safeParse(id).success ? { namespace, id } : null;
}

/** True for a key of the `unresolved` namespace: history only (never routed, resumed or given a path). */
export function isUnresolvedKey(key: string): boolean {
  return parseCardKey(key)?.namespace === UNRESOLVED_NAMESPACE;
}

/** A card as a person types it: a bare tracker id (`ABC-4`) or a key (`ws_ABC-4`). */
export const CardRef = z
  .string()
  .refine((v) => LinearId.safeParse(v).success || parseCardKey(v) !== null, {
    message: "a card is TEAM-123 or <workspace>_TEAM-123",
  });
export type CardRef = z.infer<typeof CardRef>;

/** The four states devd moves cards through. Each team names them in its config. */
export const DevdState = z.enum(["ready", "in_progress", "in_review", "done", "canceled"]);
export type DevdState = z.infer<typeof DevdState>;

/** State writes that cannot finish a card. */
export type OpenState = Exclude<DevdState, "done">;

export const SessionId = z.string().min(1).brand<"SessionId">();
export type SessionId = z.infer<typeof SessionId>;

export const MessageId = z.string().min(1).brand<"MessageId">();
export type MessageId = z.infer<typeof MessageId>;

/** The tracker id a stored card names: the id part of a key, else the value itself. */
export function trackerIdOf(card: string): string {
  const parsed = parseCardKey(card);
  return parsed === null || parsed.namespace === UNRESOLVED_NAMESPACE ? card : parsed.id;
}

/** True when two stored cards, or a key and a bare tracker id, name the same tracker card. */
export const sameCard = (a: string, b: string): boolean => trackerIdOf(a) === trackerIdOf(b);

/** `LinearId.parse` of the tracker id that a stored card (a key) names. */
export function trackerId(card: string): LinearId {
  return LinearId.parse(trackerIdOf(card));
}

/** `LinearId.safeParse` of the tracker id that a stored card (a key) names. */
export function trackerIdSafe(card: string | null | undefined) {
  return LinearId.safeParse(trackerIdOf(card ?? ""));
}

/** A stored or typed card (a key or a bare tracker id), checked; the value is returned as it is. */
export function cardRef(card: string | null | undefined): string {
  return CardRef.parse(card);
}

/** `cardRef` that reports instead of throwing. */
export function cardRefSafe(card: string | null | undefined) {
  return CardRef.safeParse(card);
}

/** True when the card is on a list a person wrote: as the key, or as the tracker id of it. */
export function exemptCard(list: readonly string[] | undefined, card: string | null): boolean {
  return (
    card !== null && (list?.includes(card) === true || list?.includes(trackerIdOf(card)) === true)
  );
}

/**
 * The session name of a card's Engineer: `eng:<key>`. The one place that builds it, so a bare
 * tracker id cannot reach a name by an interpolation.
 */
export function engineerName(card: CardKey): string {
  return `eng:${card}`;
}

/** The session name of a card's verifier: `ver:<key>`. */
export function verifierName(card: CardKey): string {
  return `ver:${card}`;
}
