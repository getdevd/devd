/** `verifierWaits` finds the verifier by card and flag, not by the name `eng:<card>`. */
import { expect, test } from "bun:test";
import { verifierWaits } from "../../../src/tick/wait-stop.ts";
import { world } from "../../helpers/verify-landed-world.ts";

function stop(w: ReturnType<typeof world>, session: string): void {
  w.store.appendEvent("tick.wait-stop", {
    session,
    card: "A-1",
    until: 9_999_999_999_999,
    reason: "x",
  });
}

test("a wait-stopped verifier named ver:<card> holds the card", () => {
  const w = world();
  stop(w, w.verifierAt(1));
  expect(verifierWaits(w.ctx, "A-1")).toBe(true);
});

test("a wait-stopped Engineer is not a verifier", () => {
  const w = world();
  stop(w, w.engineer());
  expect(verifierWaits(w.ctx, "A-1")).toBe(false);
});
