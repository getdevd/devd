import { z } from "zod";

/** The check that ends a blocker; stored as JSON text in the row. */
export const BlockerCheck = z.discriminatedUnion("kind", [
  /** The card text, at its newest stored revision, matches origin. */
  z.strictObject({ kind: z.literal("origin") }),
  /**
   * The cause names no fact that code can read: the check passes when the holder's answer is
   * stored and the holder is the EM or the owner. An ack or a TL message never passes it.
   */
  z.strictObject({ kind: z.literal("holder-answer") }),
  /** The audit forgot the finding of this key: its check recovered. */
  z.strictObject({ kind: z.literal("audit-recovered"), key: z.string() }),
  /** The folder exists. */
  z.strictObject({ kind: z.literal("path-exists"), path: z.string() }),
  /** The session is not stuck any more, or it ended. */
  z.strictObject({ kind: z.literal("session-recovered"), session: z.string() }),
  /** A verifier session started, a verdict came or the verification was reopened since it opened. */
  z.strictObject({ kind: z.literal("verifier-moved") }),
  /** The repo config now says what the environment runs (a version path, or an installed devd). */
  z.strictObject({ kind: z.literal("config-gap"), repo: z.string() }),
  /** The landed environment of the repo now shows the commit. */
  z.strictObject({ kind: z.literal("deploy-shown"), repo: z.string(), commit: z.string() }),
  /** Some running machine has every capability and host that the card's verifier criteria need. */
  z.strictObject({
    kind: z.literal("capability-fit"),
    card: z.string(),
    project: z.string(),
    repo: z.string(),
  }),
  /** `PRAGMA quick_check` of the live store file prints `ok`. */
  z.strictObject({ kind: z.literal("store-quick-check") }),
  /** The failing step ran for the card with no failure; the count is below `threshold`. */
  z.strictObject({
    kind: z.literal("failure"),
    stage: z.string(),
    threshold: z.number().int().positive(),
  }),
]);
export type BlockerCheck = z.infer<typeof BlockerCheck>;
