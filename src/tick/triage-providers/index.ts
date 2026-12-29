import { triageProviders } from "../../core/triage-registry.ts";
import { claude } from "./claude.ts";

export type { TriageProvider } from "../../core/triage-registry.ts";

/**
 * The providers by name. Add one entry to add a provider; `tick.triage.provider` then
 * accepts its name, and each pass resolves the provider here.
 */
triageProviders.claude = claude;

export { triageProviders };
