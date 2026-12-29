import { askKindSpec } from "./ask-kinds.ts";

/** What a blocker is routed from: a need of a kind, an ask of a kind, or a card blocker. */
export type BlockerSource =
  | { readonly type: "card"; readonly project: string }
  | { readonly type: "need"; readonly needKind: string; readonly project: string | null }
  | { readonly type: "ask"; readonly askKind: string; readonly project: string | null };

/** The need kinds that the TL of the project handles. */
const TL_NEEDS: ReadonlySet<string> = new Set(["deploy", "test-environment"]);

/**
 * The first holder of a blocker, by its kind and cause kind. The one table of routes:
 * - a need of kind credential, spend, decision or human-action, or of no kind: `owner`;
 * - a need of kind deploy or test-environment: `tl:<project>`;
 * - an ask of a registered ask kind: the owner of that kind;
 * - a card blocker: `tl:<project>`.
 * A route to the
 * TL of a need or ask with no known project goes to `em`: no TL can be named. An ask of an
 * unregistered kind throws.
 */
export function blockerRoute(source: BlockerSource): string {
  if (source.type === "card") return `tl:${source.project}`;
  if (source.type === "ask") {
    const spec = askKindSpec(source.askKind);
    if (spec === null) throw new Error(`ask kind ${source.askKind} is not registered`);
    return spec.owner;
  }
  if (!TL_NEEDS.has(source.needKind)) return "owner";
  return source.project === null || source.project === "" ? "em" : `tl:${source.project}`;
}
