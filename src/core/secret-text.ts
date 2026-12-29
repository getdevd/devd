/**
 * Text that looks like a secret. Code that copies outside text into a prompt, a committed file
 * or a tracker comment refuses text that matches: nothing is masked, so nothing is partly kept.
 */

/** Name parts of an environment variable that holds a credential. */
const CREDENTIAL_NAME = "(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|PASS|PWD|CREDENTIALS?|AUTH)";

/**
 * Text that looks like a key, a credential assignment or a URL with a user and password. The
 * extractor refuses a case whose text matches one, so no such value reaches a committed case.
 */
export const SECRET_PATTERNS: readonly RegExp[] = [
  // Known token prefixes.
  /\blin_(?:api|oauth)_[A-Za-z0-9]{8,}/,
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}/,
  /\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{10,}/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/,
  /\bglpat-[A-Za-z0-9_-]{16,}/,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/,
  /\bAIza[0-9A-Za-z_-]{35}\b/,
  /\bya29\.[0-9A-Za-z_-]{20,}/,
  /\bnpm_[A-Za-z0-9]{30,}/,
  /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\./,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  // An assignment to a credential-like environment name, with or without spaces around `=`.
  new RegExp(`\\b[A-Z0-9_]*${CREDENTIAL_NAME}[A-Z0-9_]*\\s*=\\s*\\S`),
  // The same in lower case, for the names that are only ever credentials.
  /\b[a-z0-9_]*(?:password|passwd|secret|token|api_?key|credentials?)\s*=\s*\S/i,
  // A URL with a user and password.
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:[^\s/@]+@/i,
];

/** The first secret pattern the text matches, or null. */
export function secretMatch(text: string): string | null {
  return SECRET_PATTERNS.find((p) => p.test(text))?.source ?? null;
}
