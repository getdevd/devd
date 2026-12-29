import { expect } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../src/core/clock.ts";
import type { Config, Connection, Owns } from "../../src/core/config.ts";
import { LinearId } from "../../src/core/ids.ts";
import type { ScopeItem } from "../../src/core/scope.ts";
import { Store } from "../../src/core/store.ts";
import { newTally, type TickCtx, tickProject } from "../../src/tick/pass.ts";
import { FakeTracker, fakeFactory } from "./fake-tracker.ts";
import { strictScope } from "./scope.ts";
import { seedSpecState } from "./spec-pass.ts";
import { StubRunner } from "./stub-runner.ts";
import { tempDir } from "./tmp.ts";

const STATES = [
  { id: "s-backlog", name: "Backlog" },
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
  { id: "s-cancel", name: "Canceled", type: "canceled" },
];
const CONN = {
  kind: "linear",
  workspace: "w",
  team: "A",
  api_key_env: "K",
  states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
} satisfies Connection;

export async function refuseRig(other = false) {
  // Loaded here, so that a test file of the helper loads on a base commit without the module.
  const step = await import("../../src/tick/refuse-todo.ts").catch(() => null);
  const admit = await import("../../src/sessions/admit.ts");
  expect(step?.refuseTodo).toBeDefined();
  expect(admit.admissionRefusalOf).toBeDefined();
  const refuseTodo = step?.refuseTodo;
  if (refuseTodo === undefined) throw new Error("refuseTodo missing");
  const dir = tempDir();
  const clock = new FakeClock(1_800_000_000_000);
  const fake = new FakeTracker(STATES);
  const { factory } = fakeFactory({ c: fake });
  const config: Config = {
    connections: other ? { c: CONN, d: CONN } : { c: CONN },
    // A project of another connection with the same team prefix, listed first.
    projects: other
      ? { q: { repo: "/r", connection: "d" }, p: { repo: "/r", connection: "c" } }
      : { p: { repo: "/r", connection: "c" } },
  };
  const o = Store.open(join(dir, "devd.db"), clock);
  if (!o.ok) throw new Error(o.error.kind);
  const store = o.value;
  const key = (id: string) => id;
  /** A Todo card seen in the tracker, with its text saved; `pass` stores a passed spec review. */
  const put = (id: string, text: string, pass: boolean, item: Partial<ScopeItem> = {}) => {
    fake.put(id, "Todo", `card ${id}`, text, { project: item.project ?? "P" });
    store.upsertTrackerCard({
      connection: "c",
      linear_id: LinearId.parse(id),
      title: `card ${id}`,
      state_id: "s-todo",
      state_name: "Todo",
      url: "",
      refreshed_at: clock.now(),
      item: JSON.stringify({ id, project: "P", milestone: null, labels: [], ...item }),
    });
    store.observeCardStage(key(id), "todo");
    store.saveCardText({
      card_id: key(id),
      connection: "c",
      title: `card ${id}`,
      description: text,
      saved_at: clock.now(),
    });
    if (pass) {
      store.addSpecReview({
        card_id: key(id),
        round: 1,
        verdict: "PASS",
        reply: "",
        draft_sha256: "0".repeat(64),
        draft: null,
      });
      seedSpecState(store, key(id), "PASS", text);
    }
  };
  const ctx = (): TickCtx => {
    const never = async (): Promise<never> => {
      throw new Error("no such call");
    };
    return {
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
      tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      escalation: { to: ["tl", "em", "owner"], afterTicks: 3, noticesPerHour: 1000 },
      tally: newTally(),
      resumed: { landed: false },
      failed: false,
    };
  };
  const pass = () =>
    tickProject("p", ctx(), async (project, c) => {
      await refuseTodo(c, project);
      return [];
    });
  /** What a start would refuse for the saved text of the card, from the one reader. */
  const why = (id: string) => admit.admissionRefusalOf(store, config, "p", key(id));
  const ready = () => store.readyTrackerCards().map((c) => `${c.linear_id}`);
  const comments = () => fake.calls.filter((c) => c.op === "comment");
  const blockers = (id: string) => store.listBlockers({ card: key(id), all: true });
  /** Gives the project this scope and the store the real scope check. */
  const scoped = (owns: Owns) => {
    const project = config.projects?.p;
    if (project === undefined) throw new Error("no project p");
    project.owns = owns;
    store.useScope(config);
    strictScope(store);
  };
  return { put, pass, why, ready, comments, blockers, store, fake, key, config, clock, scoped };
}
