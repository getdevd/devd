/** A blocker on a card that a verifier session filed is a fixture; any other card's is not. */
import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { openBlocker } from "../../../src/tick/blocker.ts";
import { tempDir } from "../../helpers/tmp.ts";

test("the creator session decides: a verifier's card is a fixture, an engineer's and a TL's are not", () => {
  const opened = Store.open(join(tempDir(), "d.db"), new FakeClock(1_800_000_000_000));
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const add = (id: string, role: "engineer" | "tl", verifier: boolean) =>
    store.insertSession({
      session_id: id,
      name: `${role}-${id}`,
      role,
      card_id: role === "engineer" ? `w_${id}` : null,
      project: "p",
      machine: "m",
      runtime: "claude",
      handle: id,
      cwd: "/w",
      status: "running",
      started_at: 1,
      ...(verifier ? { verifier: true } : {}),
    });
  add("ver", "engineer", true);
  add("eng", "engineer", false);
  add("tl", "tl", false);
  // The actor of a verifier session is its engineer name, as the card commands record it.
  store.appendEvent("card.created", { card: "V-1", actor: "eng:V-1", session: "ver" });
  store.appendEvent("card.created", { card: "E-1", actor: "eng:E-1", session: "eng" });
  store.appendEvent("card.created", { card: "T-1", actor: "tl:p", session: "tl" });
  const fixture = (card: string) =>
    openBlocker(store, {
      card,
      project: "p",
      cause: "spec-review.origin",
      detail: "d",
      remedy: { kind: "card-edit", text: "remove x" },
      check: { kind: "origin" },
    }).blocker.fixture;
  expect(fixture("V-1")).toBe(1);
  expect(fixture("E-1")).toBe(0);
  expect(fixture("T-1")).toBe(0);
  expect(fixture("N-1")).toBe(0);
});
