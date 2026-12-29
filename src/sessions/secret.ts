import crypto from "node:crypto";

/** The variable that holds a session's own secret, in that session's process env only. */
export const SESSION_SECRET_VARIABLE = "DEVD_SESSION_SECRET";

/** A new random secret for one session. */
export function newSessionSecret(): string {
  return crypto.randomBytes(32).toString("hex");
}

/** The hash HQ stores in place of the secret. */
export function hashSessionSecret(secret: string): string {
  return crypto.createHash("sha256").update(secret).digest("hex");
}
