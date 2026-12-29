/** Sends the prompt to a model and returns its text, a JSON object. It throws when the call fails. */
export type TriageProvider = (prompt: string) => Promise<string>;

/**
 * The triage providers by name. The tick registry (`src/tick/triage-providers`) fills it and
 * a test adds an entry; config load reads it here, so it needs no prior import of the tick.
 */
export const triageProviders: Record<string, TriageProvider> = {};

/** The one provider that exists before the tick registry loads. */
export const BUILT_IN_TRIAGE_PROVIDER = "claude";

/** Whether a name is a registered provider; before any entry exists, only the built-in one. */
export function triageProviderKnown(name: string): boolean {
  if (Object.keys(triageProviders).length === 0) return name === BUILT_IN_TRIAGE_PROVIDER;
  return Object.hasOwn(triageProviders, name);
}
