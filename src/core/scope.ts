import { z } from "zod";
import { trackerIdOf } from "./ids.ts";

/** One value, or a non-empty list of values without a repeat. */
const OwnsValues = (key: string) =>
  z
    .string()
    .min(1, `owns.${key} must not be empty`)
    .or(
      z
        .array(z.string().min(1, `owns.${key} must not hold an empty value`))
        .min(1, `owns.${key} must not be empty`)
        .refine((values) => new Set(values).size === values.length, `owns.${key} must not repeat`),
    );

/**
 * The scope of a project: the tracker items devd may change. An item is in scope when it matches
 * any one entry. `teams` is the namespace (the id prefix), `projects` and `milestones` match by
 * name or id. At least one key is set. `inScope` is the one decision.
 */
export const Owns = z
  .strictObject({
    label: OwnsValues("label").optional(),
    teams: OwnsValues("teams").optional(),
    projects: OwnsValues("projects").optional(),
    milestones: OwnsValues("milestones").optional(),
  })
  .refine(
    (o) => Object.values(o).some((v) => v !== undefined),
    "owns must set at least one of label, teams, projects or milestones",
  );
export type Owns = z.infer<typeof Owns>;

/**
 * A tracker item as the scope rule sees it. `project` and `milestone` are names; the ids are
 * optional, and a project entry of `owns` matches the name or the id.
 */
export type ScopeItem = {
  readonly id: string;
  readonly project: string | null;
  readonly projectId?: string | null | undefined;
  readonly milestone: string | null;
  readonly milestoneId?: string | null | undefined;
  readonly labels: readonly string[];
};

/** `ScopeItem` as stored beside a cached card. */
export const ScopeItemJson = z.object({
  id: z.string(),
  project: z.string().nullable(),
  projectId: z.string().nullable().optional(),
  milestone: z.string().nullable(),
  milestoneId: z.string().nullable().optional(),
  labels: z.array(z.string()),
});

/** The keys of `owns`, in the order a match is looked for. */
export type OwnsKey = "teams" | "projects" | "milestones" | "label";
export const OWNS_KEYS: readonly OwnsKey[] = ["teams", "projects", "milestones", "label"];

/** The values of one key of `owns`: one value is a list of one. */
export function ownsValues(owns: Owns, key: OwnsKey): readonly string[] {
  const value = owns[key];
  return value === undefined ? [] : typeof value === "string" ? [value] : value;
}

/** The namespace of an item: its id prefix, `ABC` for `ABC-5` (also for a stored card key). */
function namespaceOf(id: string): string {
  const bare = trackerIdOf(id);
  const dash = bare.lastIndexOf("-");
  return dash < 0 ? "" : bare.slice(0, dash);
}

/** The first entry of `owns` that the item matches, or null. */
export function scopeMatch(
  owns: Owns | undefined,
  item: ScopeItem,
): { readonly key: OwnsKey; readonly value: string } | null {
  if (owns === undefined) return null;
  for (const key of OWNS_KEYS) {
    for (const value of ownsValues(owns, key)) {
      if (matches(key, value, item)) return { key, value };
    }
  }
  return null;
}

function matches(key: OwnsKey, value: string, item: ScopeItem): boolean {
  switch (key) {
    case "teams":
      return namespaceOf(item.id) === value;
    case "projects":
      return item.project === value || (item.projectId ?? null) === value;
    case "milestones":
      return item.milestone === value || (item.milestoneId ?? null) === value;
    case "label":
      return item.labels.some((l) => l.toLowerCase() === value.toLowerCase());
  }
}

/**
 * The one decision of scope: true when the item matches any value of any key of `owns`. `owns`
 * unset, or no match, is false.
 */
export function inScope(owns: Owns | undefined, item: ScopeItem): boolean {
  return scopeMatch(owns, item) !== null;
}
