import { existsSync } from "node:fs";
import { type Config, REVIEW_KINDS, reviewersOf } from "../core/config.ts";

/** One credential a configured reviewer needs; `detail` never holds a secret. */
export type ReviewerCredential = {
  readonly name: "vertex-login" | "openrouter-key";
  readonly ok: boolean;
  readonly detail: string;
};

type Env = Readonly<Record<string, string | undefined>>;

/**
 * The credential checks of the reviewers the config uses: the Google application default login
 * for a `vertex` reviewer, the key variable for an `openrouter` one. A reviewer the config does
 * not use gives no check. A key is tested for presence only and never printed.
 */
export function reviewerCredentials(
  cfg: Pick<Config, "review_tool" | "review_model" | "reviewers" | "openrouter_key_var">,
  env: Env,
): readonly ReviewerCredential[] {
  const used = new Set(REVIEW_KINDS.flatMap((k) => reviewersOf(cfg, k).map((s) => s.tool)));
  const out: ReviewerCredential[] = [];
  if (used.has("vertex")) {
    const file = env.GOOGLE_APPLICATION_CREDENTIALS;
    const ok = file !== undefined && existsSync(file);
    out.push({
      name: "vertex-login",
      ok,
      detail: ok
        ? "Google application default login found"
        : "Google application default login missing: GOOGLE_APPLICATION_CREDENTIALS must name a login file",
    });
  }
  if (used.has("openrouter")) {
    const name = cfg.openrouter_key_var;
    const ok = name !== undefined && (env[name] ?? "") !== "";
    out.push({
      name: "openrouter-key",
      ok,
      detail:
        name === undefined
          ? "openrouter_key_var is not set in the config"
          : ok
            ? `key variable ${name} is set`
            : `key variable ${name} is not set`,
    });
  }
  return out;
}

/** The report field of the checks; none when no configured reviewer needs a credential. */
export function credentialPart(checks: readonly ReviewerCredential[]) {
  return checks.length === 0 ? {} : { reviewer_credentials: checks };
}

/** True when no required tool failed and every configured reviewer's credential is there. */
export const credentialsOk = (
  checks: readonly ReviewerCredential[],
  toolFailures: readonly unknown[],
): boolean => toolFailures.length === 0 && checks.every((c) => c.ok);
