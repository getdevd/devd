import type { Config } from "../core/config.ts";
import { HQ_MACHINE } from "../core/config.ts";
import { engineerName, storedKey } from "../core/ids.ts";
import type { Store, VerifyResetRequest } from "../core/store.ts";

/** What the verify-reset step reads of a tick's context. */
export type VerifyResetCtx = {
  readonly config: Pick<Config, "hq">;
  readonly store: Store;
};

const causeAsk = (r: VerifyResetRequest): string =>
  `${r.card} is blocked only by the verify cap. Why did its verifies fail? ` +
  `Run devd verify --request-reset ${r.card} --cause "<cause>" so devd can reset the cap.`;

const emAsk = (r: VerifyResetRequest): string =>
  `verify-reset: ${r.card} asks for a second verify reset (request ${r.key}); ` +
  `devd resets a card once by code. Cause: ${r.cause ?? "none"}. ` +
  `If a reset is right, run devd verify --reset ${r.card} on the host that holds the store.`;

/**
 * Rule: resets the verify cap of a card by code, once per card for its whole life, for each
 * stored request that is eligible: the card's session ended blocked by the verify cap alone,
 * and the Engineer gave a cause. The claim and the reset are one store transaction. A request
 * with no cause gets one tell to the Engineer. A request for a card that already had a reset
 * goes once to the EM as an ask that starts `verify-reset:`. HQ only: it holds the messages.
 */
export function runVerifyResets(ctx: VerifyResetCtx): void {
  if (ctx.config.hq !== undefined) return;
  for (const req of ctx.store.verifyResetRequests()) {
    if (ctx.store.eventsOfKind("verify.reset").some((e) => e.data.key === req.key)) continue;
    if (req.cause === null) {
      if (ctx.store.verifyResetCapAlone(req))
        ctx.store.sendOnce(
          "verify.reset-cause-asked",
          { key: req.key, card: req.card },
          {
            kind: "verify-reset-cause-ask",
            type: "message",
            to: engineerName(storedKey(req.card)),
            text: causeAsk(req),
          },
        );
      continue;
    }
    if (ctx.store.claimVerifyReset(req.key, HQ_MACHINE) !== "prior") continue;
    ctx.store.sendOnce(
      "verify.reset-ask",
      { key: req.key, card: req.card },
      { kind: "verify-reset-ask", type: "ask", to: "em", text: emAsk(req) },
    );
  }
}
