import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config, EscalationLevel } from "../../../src/core/config.ts";
import type { MessageKind } from "../../../src/core/message-kinds.ts";
import { type MessageRow, Store } from "../../../src/core/store.ts";
import { requestEmDigest } from "../../../src/tick/em-digest.ts";
import { escalate } from "../../../src/tick/escalate.ts";
import { remindEmOfOwnerRequests } from "../../../src/tick/owner-reminder.ts";
import { type FlagWritten, newTally, type TickCtx, tickProject } from "../../../src/tick/pass.ts";
import { episodeFlags } from "../../../src/tick/rules.ts";
import { stuckMilestone } from "../../../src/tick/stuck.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

/**
 * Criterion 1 of the card that moves the fixed EM procedures into their messages. Each test runs
 * the real sender on an isolated store, reads the queued message back, and checks it against the
 * commands and conditions that the EM role held for that message before the move. Each message
 * is checked with the operator split off and on: it must reach em, or ops where the routing rule
 * of the store moves it.
 */

const MIN = 60_000;
const AT_EM: EscalationLevel[] = ["em"];
const NOON = Date.UTC(2026, 11, 8, 12, 0, 0);

/** What the old role rule for each message held: every command and every condition. */
type Rule = readonly string[];
const OLD_RULE: {
  digest: Rule;
  reminder: Rule;
  stuck: Rule;
  cardAtEm: Rule;
  unreachable: Rule;
} = {
  digest: [
    "devd tell owner",
    "send the block below",
    "unchanged",
    "one line of your own after the block",
  ],
  reminder: [
    "In the same turn",
    "say each one to the owner in your chat reply",
    "one line each with what is needed",
    "Act on any request you can clear yourself",
    "When a request needs no answer",
    'devd ack <id> --reason "<why>"',
    "lists a closed request no more",
    "owner's stored answer also closes it",
  ],
  stuck: [
    "Decide each card once: A-2 (In Progress, no Engineer), A-1 (Backlog)",
    "start it (with a spec review first when its text changed)",
    'devd card set-milestone <id> "<later milestone>" --project p',
    "devd card move <id> canceled --project p",
    'devd card comment <id> "<one-line reason>" --project p',
    "Do not leave a card undecided",
    "goes up again if a leftover remains after 60 minutes",
  ],
  cardAtEm: [
    "devd card show A-1 --body --project p",
    "devd sessions --json --cached",
    'devd tell tl:p "A-1: <instruction>"',
    "When the card, the code and decisions.md do not settle it",
    "spending money, deleting data or changing a decision",
    'devd tell em "A-1: <question>"',
  ],
  unreachable: [
    "start a subagent that finds the cause and proposes one action",
    "unless the cause is already known (same VM, same episode)",
    "Machine recovery is yours; do not ask the TL to do VM work",
    "last recorded power state, which may be stale",
    "authorized live provider read before starting it",
    "current owner decisions and machine-specific restrictions before any provider read or VM action",
    "Never delete a VM unless the owner authorizes it",
    "Check machine slots and the current Engineer cap before recovery",
    "devd resume does not start its machine, and devd has no standalone safe start command",
    "do not invent a provider command",
    "do not assume tick or a standalone scan will establish the session state or clear unreachable",
    "do not force it gone",
    "devd session rehome eng:A-1 --machine <m>",
    "the destination holds its work and both machines are readable and the command's branch safety checks pass",
    "devd resume eng:A-1 when the session can safely resume",
    "preserve unconfirmed work and obey refusals",
  ],
};

function openStore(operator: boolean, now = NOON): { store: Store; clock: FakeClock } {
  const clock = new FakeClock(now);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  opened.value.setOperatorOn(operator);
  return { store: opened.value, clock };
}

const session = (store: Store, name: string, role: "em" | "tl" | "engineer", at: number) =>
  store.insertSession({
    session_id: `s-${name}`,
    name,
    role,
    card_id: name.startsWith("eng:") ? name.slice(4) : null,
    project: role === "em" ? null : "p",
    machine: "hq",
    runtime: "fake",
    handle: name,
    cwd: "/w",
    status: "running",
    started_at: at,
  });

/** A tell that queues the line the way `devd tell` does for the tick: sent by the owner, with its kind. */
const queueingTell =
  (store: Store): TickCtx["tell"] =>
  async (argv, before, _deadline, kind?: MessageKind) => {
    before?.();
    store.addDevdMessage({
      kind: kind ?? "tick-flag",
      type: "message",
      from: "owner",
      to: String(argv[1]),
      text: String(argv[2]),
    });
    return { exitCode: 0, stdout: "queued", stderr: "" };
  };

const sentBy = (store: Store, kind: MessageKind): MessageRow[] =>
  store.messagesOf(["em", "ops", "tl:p", "owner"]).filter((m) => m.message_kind === kind);

const modes: readonly { operator: boolean; notice: string }[] = [
  { operator: false, notice: "em" },
  { operator: true, notice: "ops" },
];

function holdsAll(text: string, parts: readonly string[]) {
  for (const part of parts) expect(text).toContain(part);
}

describe("the EM messages hold the procedure of the old role rule", () => {
  for (const { operator, notice } of modes) {
    describe(`operator.enabled ${operator}`, () => {
      test("the digest, queued by the tick step, reaches em", () => {
        const { store } = openStore(operator, NOON + 7 * 3_600_000);
        session(store, "em", "em", NOON);
        const config: Config = { em: { quiet_start: "10:00", quiet_end: "10:00" } };
        const id = requestEmDigest(store, config, NOON + 7 * 3_600_000, {});
        expect(id).not.toBeNull();
        const [m] = sentBy(store, "digest-due");
        expect(m?.id).toBe(id ?? -1);
        expect(m?.to_addr).toBe("em");
        holdsAll(m?.text ?? "", OLD_RULE.digest);
        expect(m?.text).toContain("\nSpend today: 0.00 USD");
      });

      test("the owner reminder, queued by the tick step, reaches em", () => {
        const { store } = openStore(operator);
        session(store, "em", "em", NOON);
        store.addMessage({
          kind: "session-ask",
          type: "ask",
          from: "tl:p",
          to: "owner",
          text: "BLOCKED: needs the deploy key",
          card_id: "A-1",
        });
        const id = remindEmOfOwnerRequests(store, {}, NOON + 31 * MIN);
        expect(id).not.toBeNull();
        const [m] = sentBy(store, "owner-reminder");
        expect(m?.to_addr).toBe("em");
        holdsAll(m?.text ?? "", OLD_RULE.reminder);
        expect(m?.text).toContain("card A-1");
      });

      test("a notice about a card at level em carries the steps", async () => {
        const { store } = openStore(operator);
        session(store, "em", "em", NOON);
        session(store, "tl:p", "tl", NOON);
        const ctx = {
          store,
          tell: queueingTell(store),
          escalation: { to: AT_EM, afterTicks: 3, noticesPerHour: 10 },
          life: { clock: new FakeClock(NOON) },
          tally: { notices: 0 },
        };
        const errors: string[] = [];
        await escalate(
          "p",
          ctx,
          [{ card: "A-1", key: "A-1:blocked", text: "A-1 is blocked: no reason recorded" }],
          (_c, e) => errors.push(String(e)),
        );
        expect(errors).toEqual([]);
        const [m] = sentBy(store, "tick-flag-em");
        expect(m?.to_addr).toBe(notice);
        expect(m?.text.startsWith("devd tick: A-1 is blocked: no reason recorded")).toBe(true);
        holdsAll(m?.text ?? "", OLD_RULE.cardAtEm);
        expect(m?.text).not.toContain("tell owner");
        expect(m?.text).not.toContain("ask owner");
      });

      test("a blocked card whose reason names an unreachable machine still carries the steps", async () => {
        const { store } = openStore(operator);
        session(store, "em", "em", NOON);
        session(store, "tl:p", "tl", NOON);
        const ctx = {
          store,
          tell: queueingTell(store),
          escalation: { to: AT_EM, afterTicks: 3, noticesPerHour: 10 },
          life: { clock: new FakeClock(NOON) },
          tally: { notices: 0 },
        };
        await escalate(
          "p",
          ctx,
          [
            {
              card: "A-1",
              key: "A-1:blocked",
              text: "A-1 is blocked: the host is unreachable on hq",
            },
          ],
          () => {},
        );
        const [m] = sentBy(store, "tick-flag-em");
        holdsAll(m?.text ?? "", OLD_RULE.cardAtEm);
      });

      test("a stopped machine notice carries no card steps", async () => {
        const { store } = openStore(operator);
        session(store, "em", "em", NOON);
        const ctx = {
          store,
          tell: queueingTell(store),
          escalation: { to: AT_EM, afterTicks: 3, noticesPerHour: 10 },
          life: { clock: new FakeClock(NOON) },
          tally: { notices: 0 },
        };
        await escalate(
          "p",
          ctx,
          [
            {
              card: "worker-a",
              key: "machine-stopped:worker-a:1",
              text: "worker-a has been stopped (power state stopped) with no session on it",
            },
          ],
          () => {},
        );
        const [m] = sentBy(store, "tick-flag-em");
        expect(m?.text).toContain("worker-a has been stopped");
        expect(m?.text).not.toContain("devd card show");
        expect(m?.text).not.toContain("devd tell tl:p");
      });

      test("the unreachable notice carries the recovery rule", async () => {
        const { store } = openStore(operator);
        session(store, "em", "em", NOON);
        session(store, "eng:A-1", "engineer", NOON);
        store.markSessionUnreachable("s-eng:A-1", {
          error: "ssh timeout",
          power_state: "running",
          last_activity_at: NOON,
          liveness: null,
        });
        const flags: FlagWritten[] = [];
        episodeFlags({ failed: false, tally: newTally(), store }, "p", flags);
        expect(flags).toHaveLength(1);
        const ctx = {
          store,
          tell: queueingTell(store),
          escalation: { to: AT_EM, afterTicks: 3, noticesPerHour: 10 },
          life: { clock: new FakeClock(NOON) },
          tally: { notices: 0 },
        };
        await escalate("p", ctx, flags, () => {});
        const [m] = sentBy(store, "tick-flag-em");
        expect(m?.to_addr).toBe(notice);
        expect(m?.text).toContain("A-1 is unreachable on hq: ssh timeout");
        holdsAll(m?.text ?? "", OLD_RULE.unreachable);
        // The notice names its steps once: the shared card steps are not added to it.
        expect(m?.text).not.toContain("devd tell tl:p");
      });

      test("the stuck milestone notice carries the three choices and the spec review condition", async () => {
        const { store, clock } = openStore(operator, 1_800_000_000_000);
        const fake = new FakeTracker([
          { id: "s-backlog", name: "Backlog" },
          { id: "s-todo", name: "Todo" },
          { id: "s-progress", name: "In Progress" },
          { id: "s-review", name: "In Review" },
          { id: "s-done", name: "Done", type: "completed" },
          { id: "s-cancel", name: "Canceled", type: "canceled" },
        ]);
        fake.projectList = [{ id: "pid", name: "p", url: "u" }];
        const { factory } = fakeFactory({ c: fake });
        const config: Config = {
          connections: {
            c: {
              kind: "linear",
              workspace: "w",
              team: "A",
              api_key_env: "K",
              states: {
                ready: "Todo",
                in_progress: "In Progress",
                in_review: "In Review",
                done: "Done",
              },
            },
          },
          projects: { p: { repo: "/r", connection: "c" } },
          tick: { ready_floor: 0 },
        };
        const cards: [string, string][] = [
          ["A-1", "Backlog"],
          ["A-2", "In Progress"],
        ];
        for (const [id, state] of cards)
          fake.put(id, state, `card ${id}`, "", {
            milestone: "M3",
            milestoneOrder: 3,
            project: "p",
            projectId: "pid",
          });
        session(store, "em", "em", clock.now());
        const never = async (): Promise<never> => {
          throw new Error("the stuck rule makes no such call");
        };
        const dir = tempDir();
        const ctx = (): TickCtx => ({
          config,
          env: { K: "k" },
          tracker: factory,
          store,
          unlocked: (body) => body(),
          lockLost: null,
          life: { store, clock, runner: new StubRunner(), lockDir: dir, rolesDir: dir },
          version: "0",
          seams: {
            scan: never,
            raiseCap: never,
            spawn: never,
            worker: { live: never, stopUnit: never },
          },
          tell: queueingTell(store),
          escalation: { to: ["em"], afterTicks: 3, noticesPerHour: 1000 },
          tally: newTally(),
          resumed: { landed: false },
          failed: false,
        });
        const pass = () =>
          tickProject("p", ctx(), async (project, c) => {
            const flags: FlagWritten[] = [];
            await stuckMilestone(c, project, flags);
            return flags;
          });
        await pass();
        clock.advance(61 * MIN);
        await pass();
        const [m] = sentBy(store, "tick-flag-em").filter((x) =>
          x.text.includes("milestone is stuck"),
        );
        expect(m?.to_addr).toBe(notice);
        expect(m?.text.startsWith('devd tick: p milestone is stuck: "M3"')).toBe(true);
        holdsAll(m?.text ?? "", OLD_RULE.stuck);
        // The notice names its steps once: the shared card steps are not added to it.
        expect(m?.text).not.toContain("devd tell tl:p");
      });
    });
  }
});
