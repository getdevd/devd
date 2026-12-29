import { z } from "zod";

/** What happens to an ask nobody answered: its own default text, or the chief of staff acts. */
const TerminalDefault = z.enum(["apply-default", "chief-of-staff"]);
type TerminalDefault = z.infer<typeof TerminalDefault>;

/** One ask kind: the one owner who answers it and the one terminal default. */
export type AskKindSpec = {
  readonly owner: string;
  readonly terminal_default: TerminalDefault;
};

/** Every ask kind. Each has exactly one owner and one terminal default. Later cards add kinds. */
export const ASK_KINDS: Readonly<Record<string, AskKindSpec>> = {
  "owner-decision": { owner: "owner", terminal_default: "apply-default" },
  "scope-extension": { owner: "tl:devd", terminal_default: "chief-of-staff" },
};

/** The spec of a kind, or null when the registry has no such kind. */
export function askKindSpec(kind: string): AskKindSpec | null {
  return Object.hasOwn(ASK_KINDS, kind) ? (ASK_KINDS[kind] ?? null) : null;
}

/** The problems of a registry: a kind with no owner, or a missing or invalid default. */
export function askKindProblems(registry: Readonly<Record<string, unknown>>): string[] {
  const spec = z.strictObject({
    owner: z.string().min(1),
    terminal_default: TerminalDefault,
  });
  return Object.entries(registry).flatMap(([kind, v]) => {
    const r = spec.safeParse(v);
    return r.success ? [] : [`${kind}: ${r.error.issues.map((i) => i.path.join(".")).join(", ")}`];
  });
}
