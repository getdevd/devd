import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { homeWith } from "../../helpers/hq-world.ts";
import { EMPTY } from "../../helpers/pane-fixtures.ts";
import { raceWorkers } from "../../helpers/race.ts";
import { tempDir } from "../../helpers/tmp.ts";

// Same setup as the overlapping polls in poll-followup-fresh-process.test.ts, with the poll
// reading 1 GiB free: the disk-low alarm is one extra row at the EM and the other reminders stay at two.
for (const free of ["100", "1"]) {
  test(`overlapping polls with ${free} GiB free give two reminders at the EM`, async () => {
    const home = homeWith({
      claude_model: "fake",
      usage: {
        prices: { claude: { fake: { input: 1, cache_read: 1, cache_write: 1, output: 1 } } },
      },
      machines: { hq: { slots: 4 } },
      pane_check_daily_cap: 0,
      tick: { triage: { daily_cap: 0 } },
      connections: {
        c1: {
          kind: "linear",
          workspace: "w",
          team: "A",
          api_key_env: "K1",
          states: {
            ready: "Todo",
            in_progress: "In Progress",
            in_review: "In Review",
            done: "Done",
          },
        },
      },
      projects: { p: { repo: "/r/o/p", connection: "c1" } },
    });
    const clock = new FakeClock(1_800_000_000_000);
    const opened = Store.open(join(home, ".devd", "devd.db"), clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    const store = opened.value;
    try {
      const id = "00000000-0000-4000-8000-000000000001";
      store.insertSession({
        session_id: id,
        name: "em",
        role: "em",
        card_id: null,
        project: null,
        machine: "hq",
        runtime: "fake",
        handle: id,
        cwd: home,
        status: "running",
        started_at: clock.now(),
      });
      for (let i = 0; i < 8; i++)
        store.addMessage({
          kind: "session-ask",
          type: "ask",
          from: `tl:p${i}`,
          to: "em",
          text: "same question",
        });
      const notice = store.addMessage({
        kind: "session-tell",
        type: "message",
        from: "tl:p",
        to: "em",
        text: "cap notice",
      });
      store.appendEvent("spec.cap-noticed", { card: "A-1", message: notice, to: "em" });
      clock.advance(11 * 60_000);
      store.setIdleSince(id, clock.now());
      writeFileSync(join(home, "pane.txt"), EMPTY);
      const args = [home, id, String(clock.now()), free];
      const results = await raceWorkers(
        join(import.meta.dir, "poll-manager-reminders.worker.ts"),
        [args, args],
        join(tempDir(), "barrier"),
        undefined,
        15_000,
      );
      expect(results.map((r) => [r.exitCode, r.stderr])).toEqual([
        [0, ""],
        [0, ""],
      ]);
      const reminders = store
        .messagesOf(["em"])
        .filter(
          (m) =>
            m.from_addr === "poll" &&
            m.message_kind !== "login-missing" &&
            m.message_kind !== "disk-low",
        );
      const low = store.messagesOf(["em"]).filter((m) => m.message_kind === "disk-low");
      expect(low).toHaveLength(free === "1" ? 1 : 0);
      expect(reminders).toHaveLength(2);
    } finally {
      store.close();
    }
  }, 40_000);
}
