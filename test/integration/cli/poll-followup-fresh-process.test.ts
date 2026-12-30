import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { run } from "../../../src/core/run.ts";
import { Store } from "../../../src/core/store.ts";
import { TICK_TELLS_PER_PASS } from "../../../src/tick/calls.ts";
import { execHeld } from "../../helpers/cli.ts";
import { pinnedHq } from "../../helpers/disk-guard.ts";
import { childEnv, recordChild } from "../../helpers/env.ts";
import { depsFor, homeWith } from "../../helpers/hq-world.ts";
import { EMPTY } from "../../helpers/pane-fixtures.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { raceWorkers, realClock, waitForFile } from "../../helpers/race.ts";
import { tempDir } from "../../helpers/tmp.ts";

// Two passes, each with a 15 s deadline: the longest chain of waits is 30 s.
const PASS_MS = 15_000;

test("a second poll process on the same store tells no follow-up twice", async () => {
  const dir = tempDir();
  const db = join(dir, "d.db");
  const opened = Store.open(db, realClock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const ids = [1, 2, 3].map((n) => store.addFollowup("c1", "A-1", `t${n}`));
  store.appendEvent("card.done", { card: "A-1", session: "x" });
  const pass = async () => {
    const res = await run(
      {
        cmd: process.execPath,
        args: [join(REPO_ROOT, "test/helpers/poll-pass.worker.ts"), db],
        purpose: "test: one poll pass",
        timeoutMs: PASS_MS,
        env: childEnv(dir),
      },
      { clock: realClock, logger: new MemoryLogger(realClock), onSpawn: recordChild },
    );
    if (!res.ok) throw new Error(res.error.kind);
    return res.value;
  };
  const first = await pass();
  const second = await pass();
  expect([first.exitCode, first.stdout.trim()]).toEqual([0, "told 3"]);
  expect([second.exitCode, second.stdout.trim()]).toEqual([0, "told 0"]);
  const texts = store.messagesOf(["tl:p1"]).map((m) => m.text);
  expect(texts).toHaveLength(1);
  for (const id of ids) expect(texts[0]).toContain(`follow-up ${id} `);
  store.close();
});

test("concurrent processes produce one reminder for one notice", async () => {
  const clock = new FakeClock(realClock.now() - 11 * 60_000);
  const path = join(tempDir(), "db.sqlite");
  const opened = Store.open(path, clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  for (let n = 0; n < 4; n++) {
    const id = store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "tl:p",
      to: "em",
      text: "private finding",
    });
    store.appendEvent("spec.cap-noticed", { card: `A-${n}`, message: id, to: "em" });
  }
  const dir = tempDir();
  const release = join(dir, "release");
  const source = `import { existsSync, writeFileSync } from 'node:fs'; import { Store } from './src/core/store.ts'; import { realClock } from './test/helpers/race.ts'; import { specCapReminders } from './src/poll/spec-cap-reminders.ts'; const [path, ready, release] = process.argv.slice(1); const clock = realClock; const opened = Store.open(path, clock); if (!opened.ok) process.exit(1); writeFileSync(ready, 'ready'); while (!existsSync(release)) await Bun.sleep(5); specCapReminders(opened.value, clock); opened.value.close();`;
  const ready1 = join(dir, "ready1");
  const ready2 = join(dir, "ready2");
  const req = (ready: string) => ({
    cmd: process.execPath,
    args: ["-e", source, path, ready, release],
    purpose: "check concurrent cap reminders",
    // hygiene-allow real-deadline: bounds each child and handshake; execHeld cancels and reaps on cleanup.
    timeoutMs: 10_000,
  });
  const one = execHeld(req(ready1));
  const two = execHeld(req(ready2));
  try {
    await Promise.all([waitForFile(ready1, 5_000), waitForFile(ready2, 5_000)]);
    writeFileSync(release, "go");
    const results = await Promise.all([one.done, two.done]);
    expect(results.map((r) => r.exitCode)).toEqual([0, 0]);
    expect(store.eventsOfKind("spec.cap-reminded")).toHaveLength(4);
    expect(store.messagesOf(["em"]).filter((m) => m.from_addr === "poll")).toHaveLength(1);
  } finally {
    await Promise.all([one.cancel(), two.cancel()]);
    store.close();
  }
});

const ManagerPoll = z.object({
  code: z.number(),
  errors: z.string(),
  overlapping: z.boolean(),
  modelCalls: z.number(),
  interactions: z.number(),
  typed: z.number(),
  entered: z.number(),
  starts: z.number(),
});

for (const pane of ["busy", EMPTY]) {
  for (const count of [8, 32]) {
    test(`overlapping complete polls: ${pane === "busy" ? "busy" : "idle"} manager, ${count} asks`, async () => {
      const home = homeWith({
        claude_model: "fake",
        usage: {
          prices: { claude: { fake: { input: 1, cache_read: 1, cache_write: 1, output: 1 } } },
        },
        machines: { hq: pinnedHq(4) },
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
        const asks = Array.from({ length: count }, (_, i) =>
          store.addMessage({
            kind: "session-ask",
            type: "ask",
            from: `tl:p${i}`,
            to: "em",
            text: "same question",
          }),
        );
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
        writeFileSync(join(home, "pane.txt"), pane);
        const results = await raceWorkers(
          join(import.meta.dir, "poll-manager-reminders.worker.ts"),
          [
            [home, id, String(clock.now())],
            [home, id, String(clock.now())],
          ],
          join(tempDir(), "barrier"),
          undefined,
          PASS_MS,
        );
        for (const result of results) expect(result.stderr).toBe("");
        expect(results.map((r) => r.exitCode)).toEqual([0, 0]);
        const polls = results.map((r) => ManagerPoll.parse(JSON.parse(r.stdout)));
        for (const poll of polls) {
          expect(poll.code).toBe(0);
          expect(poll.overlapping).toBe(true);
          expect([poll.modelCalls, poll.starts]).toEqual([0, 0]);
          // Immediate notification, delivery recovery and session backstop, plus tick's tell quota.
          const attempts = 3 + TICK_TELLS_PER_PASS;
          expect(poll.typed).toBeLessThanOrEqual(attempts);
          // This fake pane needs at most six interactions to type and submit one pointer.
          expect(poll.interactions).toBeLessThanOrEqual(
            pane === "busy" ? attempts + 6 : attempts * 6 + 6,
          );
        }
        const reminders = store
          .messagesOf(["em"])
          .filter((m) => m.from_addr === "poll" && m.message_kind !== "login-missing");
        expect(reminders).toHaveLength(2);
        expect(store.eventsOfKind("spec.cap-reminded")).toHaveLength(1);
        const digest = reminders.filter((m) => m.text.startsWith("unanswered:"));
        expect(digest).toHaveLength(1);
        expect(digest[0]?.text).toContain(`${count} requests need an answer`);
        expect(digest[0]?.text).toContain(asks.slice(-5).reverse().join(", "));
        expect(digest[0]?.text).toContain("devd messages em --json");
        let inbox = "";
        expect(
          await main(
            ["inbox", "--json", "--peek"],
            depsFor(
              { home, clock, env: { DEVD_SESSION_ID: id, DEVD_SESSION_SECRET: "test-secret" } },
              (t) => {
                inbox += t;
              },
              (t) => {
                throw new Error(t);
              },
            ),
          ),
        ).toBe(0);
        // With no owner transport the EM also lists the poll's rows to the owner.
        const listed: { id: number; to_addr: string }[] = JSON.parse(inbox).messages;
        // The poll's own notices are stored at em and listed too: they are not the rows under test.
        const polled = new Set(
          store
            .messagesOf(["em"])
            .filter((m) => m.message_kind === "login-missing" || m.from_addr === "devd")
            .map((m) => m.id),
        );
        expect(
          listed.filter((m) => m.to_addr !== "owner" && !polled.has(m.id)).map((m) => m.id),
        ).toEqual([...asks, notice, ...reminders.map((m) => m.id)].sort((a, b) => a - b));
        expect(store.messagesOf(["em"]).every((m) => m.acked_at === null)).toBe(true);
        const pushed = store.eventsOfKind("message.pointer-pushed");
        if (pane === "busy") {
          expect(pushed).toHaveLength(0);
          writeFileSync(join(home, "pane.txt"), EMPTY);
          const recovered = await raceWorkers(
            join(import.meta.dir, "poll-manager-reminders.worker.ts"),
            [
              [home, id, String(clock.now())],
              [home, id, String(clock.now())],
            ],
            join(tempDir(), "recovery-barrier"),
            undefined,
            PASS_MS,
          );
          expect(recovered.map((r) => r.exitCode)).toEqual([0, 0]);
          const delivery = recovered.map((r) => ManagerPoll.parse(JSON.parse(r.stdout)));
          expect(delivery.reduce((n, p) => n + p.typed, 0)).toBeGreaterThan(0);
          expect(delivery.reduce((n, p) => n + p.entered, 0)).toBeGreaterThan(0);
          const recoveredPointers = store.eventsOfKind("message.pointer-pushed");
          // A pointer names the oldest pending message; the inbox below lists the reminders too.
          expect(recoveredPointers.map((e) => e.data.message)).toContain(asks[0]);
          let recoveredInbox = "";
          expect(
            await main(
              ["inbox", "--json", "--peek"],
              depsFor(
                { home, clock, env: { DEVD_SESSION_ID: id, DEVD_SESSION_SECRET: "test-secret" } },
                (text) => {
                  recoveredInbox += text;
                },
                (text) => {
                  throw new Error(text);
                },
              ),
            ),
          ).toBe(0);
          const recoveredMessages = JSON.parse(recoveredInbox).messages;
          for (const reminder of reminders)
            expect(
              recoveredMessages.find((message: { id: number }) => message.id === reminder.id),
            ).toEqual(reminder);
          const pendingIds = store.pendingMessages(["em"]).map((m) => m.id);
          expect(recoveredPointers.every((e) => pendingIds.includes(Number(e.data.message)))).toBe(
            true,
          );
          expect(
            store
              .messagesOf(["em"])
              .filter((m) => m.from_addr === "poll" && m.message_kind !== "login-missing"),
          ).toHaveLength(2);
        } else {
          expect(polls.reduce((n, p) => n + p.typed, 0)).toBeGreaterThan(0);
          expect(polls.reduce((n, p) => n + p.entered, 0)).toBeGreaterThan(0);
          const pendingIds = store.pendingMessages(["em"]).map((m) => m.id);
          expect(pushed.every((e) => pendingIds.includes(Number(e.data.message)))).toBe(true);
        }
        expect(store.eventsOfKind("tick.beat").length).toBeGreaterThan(0);
      } finally {
        store.close();
      }
    }, 40_000);
  }
}
