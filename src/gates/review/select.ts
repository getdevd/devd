import type { ReviewTool } from "../../core/config.ts";
import type { ReviewerFactory } from "./reviewer.ts";

/** The reviewer factory that builds the reviewer for the tool the caller names. */
export function selectReviewer(
  byTool: Readonly<Record<ReviewTool, ReviewerFactory>>,
): ReviewerFactory {
  return (deps) => byTool[deps.tool](deps);
}
