import { z } from "zod";
import { LinearId } from "./ids.ts";

/** The seven kinds of typed condition that end a stop. The set is closed. */
const StopKind = z.enum(["command", "dependency", "deploy", "reply", "need", "time", "rehearsal"]);
type StopKind = z.infer<typeof StopKind>;

/** A condition that code can read: its kind and the thing it names. */
export type StopCondition = { readonly kind: StopKind; readonly ref: string };

/** The forms `devd waiting --until` takes, as a refusal lists them. */
export const STOP_FORMS: readonly string[] = [
  "command:<name>",
  "dependency:<card>",
  "deploy:<env>@<commit>",
  "reply:<ask id>",
  "need:<need id>",
  "time:<epoch seconds>",
  "rehearsal:<card>",
];

const COMMAND = /^[a-z][a-z0-9-]*$/;
const DEPLOY = /^[A-Za-z0-9][\w.-]*@[0-9a-f]{7,40}$/i;
const EPOCH_SECONDS = /^\d{1,15}$/;
const ID = /^[1-9]\d*$/;
const CARD_REF = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

/** The condition named by `text`, or null when it is not one of the forms. */
export function parseStopCondition(text: string): StopCondition | null {
  const at = text.indexOf(":");
  if (at < 0) return null;
  const named = StopKind.safeParse(text.slice(0, at));
  const ref = text.slice(at + 1);
  if (!named.success) return null;
  const kind = named.data;
  const ok =
    (kind === "command" && COMMAND.test(ref)) ||
    (kind === "dependency" && LinearId.safeParse(ref).success) ||
    (kind === "deploy" && DEPLOY.test(ref)) ||
    (kind === "reply" && ID.test(ref)) ||
    (kind === "need" && ID.test(ref)) ||
    (kind === "time" && EPOCH_SECONDS.test(ref)) ||
    (kind === "rehearsal" && CARD_REF.test(ref));
  return ok ? { kind, ref } : null;
}

/** The condition as the text `devd waiting --until` takes. */
export const stopConditionText = (c: StopCondition): string => `${c.kind}:${c.ref}`;

/** The condition held in an event field, or null when the field is not a typed condition. */
export function stopConditionOf(value: unknown): StopCondition | null {
  const field = z.object({ kind: z.string(), ref: z.string() }).safeParse(value);
  return field.success ? parseStopCondition(`${field.data.kind}:${field.data.ref}`) : null;
}

/** The condition as the field of an event. */
export const stopConditionField = (c: StopCondition): { kind: string; ref: string } => ({
  kind: c.kind,
  ref: c.ref,
});
