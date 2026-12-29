/** The poll sends no copy up of an ask that `em` already holds as the stand-in lead. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { pollOnce } from "../../../src/poll/poll.ts";
import { homeWith } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

const MIN = 60_000;
const T0 = 1_800_000_000_000;

async function run(extra: object) {
  const clock = new FakeClock(T0);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const home = homeWith({ projects: { devd: { repo: tempDir() } }, ...extra });
  const loaded = loadConfig(join(home, ".devd", "config.json"));
  if (!loaded.ok) throw new Error("config");
  const ids = ["tl:devd", "ops"].map((to) => {
    const id = store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "eng:MOX-1",
      to,
      text: `a question\nCard: MOX-1; project: devd`,
    });
    store.appendEvent("ask.sent", { session: "eng:MOX-1", ask: id });
    return id;
  });
  clock.advance(300 * MIN);
  await pollOnce({
    store,
    clock,
    config: loaded.value,
    env: {},
    tracker: () => {
      throw new Error("no tracker");
    },
  });
  return { escalated: store.eventsOfKind("ask.escalated").map((e) => e.data.message), ids };
}

describe("an old ask to the lead or ops", () => {
  test("is not copied up on a one-machine install", async () => {
    const r = await run({});
    expect(r.escalated).toEqual([]);
  });

  test("is copied up on a config with machines", async () => {
    const r = await run({ machines: { hq: { slots: 4 } } });
    expect(r.escalated.sort()).toEqual([...r.ids].sort());
  });
});
