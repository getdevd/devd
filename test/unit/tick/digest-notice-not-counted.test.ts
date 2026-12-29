/** A notice that the tick raised is listed apart in the digest and is not counted as a need. */
import { expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { buildOwnerDigest } from "../../../src/tick/em-digest.ts";
import { tempDir } from "../../helpers/tmp.ts";

const DAY = Date.UTC(2026, 11, 8);
const CONFIG: Config = { em: { quiet_start: "10:00", quiet_end: "10:00" } };

test("one tick notice and one owner ask: the header counts 1 and the notice is listed apart", () => {
  const home = tempDir();
  mkdirSync(join(home, ".devd"), { recursive: true });
  const clock = new FakeClock(DAY);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const message = store.addDevdMessage({
    kind: "owner-decisions-open",
    type: "message",
    from: "poll",
    to: "em",
    text: "No Engineer runs and a Todo card waits.",
    message_class: "owner-decision",
  });
  store.appendEvent("tick.incident", { incident: "no-engineers", at: DAY, message });
  store.addMessage({
    kind: "session-ask",
    type: "ask",
    from: "em",
    to: "owner",
    text: "ship the thing?",
  });
  clock.advance(60_000);
  const d = buildOwnerDigest(store, CONFIG, { HOME: home }, clock.now(), { write: false });
  expect(d.verdict).toContain("1 needs you");
  expect(d.you).toHaveLength(1);
  expect(d.text).toContain("notice: No Engineer runs");
});
