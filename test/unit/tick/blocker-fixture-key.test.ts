/** The card commands store the tracker id; a blocker names the card by its key. Both find the creator. */
import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { openBlocker } from "../../../src/tick/blocker.ts";
import { tempDir } from "../../helpers/tmp.ts";

test("a verifier's card is a fixture when the blocker holds the card key", () => {
  const opened = Store.open(join(tempDir(), "d.db"), new FakeClock(1_800_000_000_000));
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  store.insertSession({
    session_id: "ver",
    name: "eng:V",
    role: "engineer",
    card_id: "w_V",
    project: "p",
    machine: "m",
    runtime: "claude",
    handle: "ver",
    cwd: "/w",
    status: "running",
    started_at: 1,
    verifier: true,
  });
  store.appendEvent("card.created", { card: "SBY-91", actor: "eng:V", session: "ver" });
  const open = (card: string) =>
    openBlocker(store, {
      card,
      project: "p",
      cause: "spec-review.origin",
      detail: "d",
      remedy: { kind: "card-edit", text: "remove x" },
      check: { kind: "origin" },
    }).blocker.fixture;
  expect(open("lower-workspace_SBY-91")).toBe(1);
  expect(open("lower-workspace_SBY-92")).toBe(0);
});
