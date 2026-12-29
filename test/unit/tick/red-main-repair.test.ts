import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { passSteps } from "../../../src/cli/tick.ts";
import { setBareIdCompat } from "../../../src/core/card-namespaces.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config, RankKey } from "../../../src/core/config.ts";
import { clockDeadline } from "../../../src/core/deadline.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { isRepairOf, openRepairs, repairCardOf } from "../../../src/core/repair-records.ts";
import { err, ok } from "../../../src/core/result.ts";
import { Store, type VerifyStage } from "../../../src/core/store.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import { shipCard } from "../../../src/ship/ship.ts";
import {
  type BaseRedDeps,
  baseRedReply,
  noteFlakyIn,
  noteTimeoutIn,
  openIncident,
} from "../../../src/tick/base-red.ts";
import { TickCalls } from "../../../src/tick/calls.ts";
import type { SlotCtx } from "../../../src/tick/finish.ts";
import { groomPass } from "../../../src/tick/groom.ts";
import {
  type GroomSeams,
  type GroomState,
  readGroom,
  sha256,
  writeGroom,
} from "../../../src/tick/groom-state.ts";
import { runGroomUnit } from "../../../src/tick/groom-unit.ts";
import { recordPark } from "../../../src/tick/park.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import {
  likelyCommits,
  type RepairSeams,
  type RepoRef,
  redMainRepair,
  repairProjectsFirst,
  repairText,
} from "../../../src/tick/red-main-repair.ts";
import { runSteps } from "../../../src/tick/steps.ts";
import {
  focusRefusal,
  listCards,
  openConnection,
  readOpenCards,
} from "../../../src/trackers/cards.ts";
import type { CodeHostError, Unreadable } from "../../../src/vcs/code-host.ts";
import { verifyCard } from "../../../src/verify/verify.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { fakeUnits, quiet } from "../../helpers/groom-units.ts";
import { addLiveTl } from "../../helpers/live-tl.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { passReadyCards } from "../../helpers/ready-pass.ts";
import { specPass } from "../../helpers/spec-pass.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
const STATES = [
  { id: "s-back", name: "Backlog", type: "backlog" },
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
  { id: "s-canceled", name: "Canceled", type: "canceled" },
];
const A = "a".repeat(40);
const B = "b".repeat(40);
const GREEN = "c".repeat(40);
const REPO = "git@example.com:org/app.git";
const OTHER = "git@example.com:org/lib.git";
const T1 = "test/unit/one.test.ts";
const T2 = "test/unit/two.test.ts";
const T3 = "test/unit/three.test.ts";

/** One project `p` with a fake tracker, a milestone and a store; the repos seam names its repos. */
function world(repos: readonly RepoRef[] = [ref("p", REPO, "app")], projects = ["p"]) {
  const dir = tempDir();
  const conn: NonNullable<Config["connections"]>[string] = {
    kind: "linear",
    workspace: "w",
    team: "A",
    api_key_env: "K",
    states: {
      ready: "Todo",
      in_progress: "In Progress",
      in_review: "In Review",
      done: "Done",
      canceled: "Canceled",
    },
  };
  const config: Config = {
    connections: { c: conn },
    projects: Object.fromEntries(
      projects.map((p) => [p, { repo: `/r/${p}`, connection: "c", current_milestone: "M1" }]),
    ),
  };
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const fake = new FakeTracker(STATES);
  fake.projectList = projects.map((name) => ({ id: `id-${name}`, name, url: "" }));
  for (const name of projects)
    fake.projectMilestones.set(`id-${name}`, [{ id: `m-${name}`, name: "M1", sortOrder: 1 }]);
  const { factory } = fakeFactory({ c: fake });
  const runner = new StubRunner();
  const ctx: TickCtx = {
    config,
    tracker: factory,
    unlocked: async (body) => body(),
    lockLost: null,
    store,
    life: {
      store,
      runner,
      runnerFor: () => runner,
      machines: { hq: { slots: 4 } },
      maxEngineers: 4,
      clock,
      lockDir: join(dir, "locks"),
      rolesDir: tempDir(),
      ensure: async () => ok(undefined),
    },
    version: "0.0.0",
    env: { HOME: dir, K: "key" },
    seams: {
      scan: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      raiseCap: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      spawn: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      worker: {
        live: async () => {
          throw new Error("no worker");
        },
        stopUnit: async () => {
          throw new Error("no worker");
        },
      },
    },
    escalation: { to: [], afterTicks: 1 },
    tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  };
  const seams: RepairSeams = { repos: async () => [...repos] };
  const step = () => redMainRepair(ctx, seams);
  const red = (repo: string, commit: string, check: string, output = "") =>
    openIncident(store, repo, commit, check, "", output);
  const creates = () => fake.calls.filter((c) => c.op === "createCard");
  const comments = () => fake.calls.filter((c) => c.op === "comment");
  const told = (to: string) => store.messagesOf([to]);
  return { dir, config, store, fake, ctx, seams, step, red, creates, comments, told, clock };
}

function ref(project: string, repo: string, name: string): RepoRef {
  return { project, repo, name, test: ["bun", "test"] };
}

describe("the repair card of a red main", () => {
  test("two red checks of one commit give one urgent bug card in the current milestone", async () => {
    const w = world();
    w.red(REPO, A, T1, "line 1\nFAIL one\n");
    w.red(REPO, A, T2);
    await w.step();
    const made = w.creates();
    expect(made).toHaveLength(1);
    const card = made[0];
    if (card?.op !== "createCard") throw new Error("no card");
    expect(card.kind).toBe("bug");
    expect(card.priority).toBe("urgent");
    expect(card.milestone).toBe("M1");
    // The text names both checks, the commit, the likely commits and the output lines.
    expect(card.description).toContain("Repo: app");
    expect(card.description).toContain(`* ${T1}`);
    expect(card.description).toContain(`* ${T2}`);
    expect(card.description).toContain(`Red commit: ${A}`);
    expect(card.description).toContain("Likely commits");
    expect(card.description).toContain("FAIL one");
    expect(card.description).toContain("The one condition:");
    expect(card.description).not.toContain("## Files");
    // One unit criterion runs both files with the test command of the repo.
    const criteria = card.description.split("## Acceptance criteria")[1] ?? "";
    expect(criteria.match(/^C\d+ \|/gm)).toHaveLength(1);
    expect(criteria).toContain(`run: \`bun test ${T1} ${T2}\``);
    expect(criteria).toContain("kind: unit");
    // The record names the repo, the checks, the commit and the card.
    expect(openRepairs(w.store)).toEqual([
      { project: "p", repo: REPO, card: "FAKE-100", key: "FAKE-100", checks: [T1, T2], commit: A },
    ]);
    expect(repairCardOf(w.store, REPO)).toBe("FAKE-100");
  });

  test("a second tick and a second incident on the same check file nothing", async () => {
    const w = world();
    w.red(REPO, A, T1);
    await w.step();
    await w.step();
    // The same check turns red again on a later commit while the card is open.
    w.store.moveBaseRed(REPO, T1, B, "");
    w.red(REPO, B, T1);
    await w.step();
    expect(w.creates()).toHaveLength(1);
    expect(w.comments()).toHaveLength(0);
    expect(w.fake.cards.size).toBe(1);
  });

  test("a new red check while the card is open files no card and adds one comment and one message", async () => {
    const w = world();
    w.red(REPO, A, T1);
    await w.step();
    w.store.insertSession({
      session_id: "eng-1",
      name: "eng:FAKE-100",
      role: "engineer",
      card_id: "FAKE-100",
      project: "p",
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: "/r",
      status: "running",
      started_at: NOW,
    });
    w.red(REPO, B, T2, "second output");
    await w.step();
    await w.step();
    expect(w.creates()).toHaveLength(1);
    expect(w.comments()).toHaveLength(1);
    const said = w.comments()[0];
    expect(said?.op === "comment" && said.body).toContain(T2);
    expect(openRepairs(w.store)[0]?.checks).toEqual([T1, T2]);
    const tellings = w.store.eventsOfKind("red-main.repair").map((e) => e.data.checks);
    expect(tellings).toEqual([T1, `${T1}\n${T2}`]);
    expect(w.told("eng:FAKE-100").filter((m) => m.text.includes(T2))).toHaveLength(1);
  });

  test("a flaky test and a timeout file nothing", async () => {
    const w = world();
    noteFlakyIn(w.store, REPO, A, T1, "x", "y");
    noteTimeoutIn(w.store, REPO, A, [T2]);
    await w.step();
    expect(w.creates()).toHaveLength(0);
    expect(w.fake.cards.size).toBe(0);
  });

  test("a project with two repositories files one card for each red repo", async () => {
    const w = world([ref("p", REPO, "app"), ref("p", OTHER, "lib")]);
    w.red(REPO, A, T1);
    w.red(OTHER, B, T3);
    await w.step();
    await w.step();
    expect(w.creates()).toHaveLength(2);
    const held = openRepairs(w.store).map((r) => [r.repo, r.checks]);
    expect(held).toContainEqual([OTHER, [T3]]);
    expect(held).toContainEqual([REPO, [T1]]);
    // A third red check of the first repo joins that repo's card only.
    w.red(REPO, A, T2);
    await w.step();
    expect(w.creates()).toHaveLength(2);
    expect(w.comments()).toHaveLength(1);
  });

  test("the card goes to the first project by name that has the repo and a connection", async () => {
    const w = world([ref("q", REPO, "app"), ref("p", REPO, "app")], ["q", "p"]);
    w.red(REPO, A, T1);
    await w.step();
    expect(openRepairs(w.store)[0]?.project).toBe("p");
  });

  test("a repo with no project gets no card and one message asks the EM", async () => {
    const w = world([]);
    w.red(REPO, A, T1);
    await w.step();
    await w.step();
    expect(w.creates()).toHaveLength(0);
    const asks = w.store.eventsOfKind("red-main.repair-unplaced");
    expect(asks).toHaveLength(1);
  });

  test("the likely commits are the landings after the last commit that passed the check", () => {
    const w = world();
    const land = (n: number | string, card: string) =>
      w.store.appendEvent("card.landed", { card, commit: String(n).repeat(40), repo: "app" });
    for (let n = 1; n <= 4; n++) land(n, `w_X-${n}`);
    w.store.putBaseCheck(REPO, "2".repeat(40), T1, false);
    const likely = likelyCommits(w.store, REPO, "app", "4".repeat(40), [T1]);
    expect(likely.map((l) => l.card)).toEqual(["w_X-3", "w_X-4"]);
    // With no passing commit known, the last 10 landings are listed.
    for (let n = 5; n <= 9; n++) land(n, `w_X-${n}`);
    for (const [n, c] of ["a", "b", "c", "d"].entries()) land(c, `w_Y-${n}`);
    expect(likelyCommits(w.store, REPO, "app", "d".repeat(40), [T2])).toHaveLength(10);
  });
});

describe("main turns green before or after the Engineer starts", () => {
  /** Releases the incident of each check the way the base-check pass does. */
  const release = (w: ReturnType<typeof world>, ...checks: string[]) => {
    for (const c of checks) w.store.releaseBaseRed(REPO, c, GREEN);
  };

  test("before the start the groom ends, the card is Canceled and one comment names the green commit", async () => {
    const w = world();
    w.red(REPO, A, T1);
    await w.step();
    w.store.appendEvent("groom.state", {
      key: "groom:p",
      card: "FAKE-100",
      sha: "x",
      status: "open",
      phase: "review",
    });
    release(w, T1);
    await w.step();
    await w.step();
    const card = await w.fake.card(LinearId.parse("FAKE-100"));
    expect(card.ok && card.value.state.name).toBe("Canceled");
    expect(w.comments()).toHaveLength(1);
    const body = w.comments()[0];
    expect(body?.op === "comment" && body.body).toContain(GREEN);
    expect(openRepairs(w.store)).toEqual([]);
    const states = w.store.eventsOfKind("groom.state").map((e) => e.data.status);
    expect(states.at(-1)).toBe("closed");
    expect(isRepairOf(w.store, REPO, "FAKE-100")).toBe(false);
  });

  test("after the start the card stays open and the Engineer gets one message", async () => {
    const w = world();
    w.red(REPO, A, T1);
    await w.step();
    w.store.insertSession({
      session_id: "eng-1",
      name: "eng:FAKE-100",
      role: "engineer",
      card_id: "FAKE-100",
      project: "p",
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: "/r",
      status: "running",
      started_at: NOW,
    });
    release(w, T1);
    await w.step();
    await w.step();
    const card = await w.fake.card(LinearId.parse("FAKE-100"));
    expect(card.ok && card.value.state.name).not.toBe("Canceled");
    expect(w.comments()).toHaveLength(0);
    expect(openRepairs(w.store)).toEqual([]);
    const told = w.store
      .eventsOfKind("red-main.repair-ended")
      .map((e) => [e.data.why, e.data.commit]);
    expect(told).toEqual([["green", GREEN]]);
  });

  test("a project whose repair card waits for a start goes first in the pass", async () => {
    const w = world([ref("q", REPO, "app")], ["p", "q"]);
    w.red(REPO, A, T1);
    await w.step();
    expect(repairProjectsFirst(w.store, w.config, w.ctx.env, w.ctx.tracker, ["p", "q"])).toEqual([
      "q",
      "p",
    ]);
    // Once an Engineer runs the card the project keeps its place.
    w.store.insertSession({
      session_id: "eng-1",
      name: "eng:FAKE-100",
      role: "engineer",
      card_id: "FAKE-100",
      project: "q",
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: "/r",
      status: "running",
      started_at: NOW,
    });
    expect(repairProjectsFirst(w.store, w.config, w.ctx.env, w.ctx.tracker, ["p", "q"])).toEqual([
      "p",
      "q",
    ]);
  });
});

// ---- the card text, ordering and the milestone and focus refusals ---------------------------

/** The text of a repair card as the step writes it, with a harmless test command. */
const repairDescription = (checks: readonly string[] = [T1, T2]): string =>
  repairText({
    name: "app",
    test: ["true"],
    checks,
    commit: A,
    likely: [],
    output: "",
  }).description;

/** Records the repair card of `repo` as the step does after it filed the card. */
const recordRepair = (store: Store, project: string, card: string, repo = REPO): void => {
  store.openBaseRedRow(repo, A, T1, "");
  store.appendEvent("red-main.repair", { project, repo, card, checks: T1, commit: A });
};

describe("the order of the picks", () => {
  const conn: NonNullable<Config["connections"]>[string] = {
    kind: "linear",
    workspace: "w",
    team: "A",
    api_key_env: "K",
    states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
  };

  function readyWorld(repair: boolean, focusEpics?: string) {
    const dir = tempDir();
    const config: Config = {
      connections: { c: conn },
      projects: {
        p: {
          repo: "/r",
          connection: "c",
          ...(focusEpics === undefined ? {} : { focus_epic: focusEpics }),
        },
      },
      rank: { keys: ["started"] },
    };
    const store = Store.open(join(dir, "devd.db"), new FakeClock(NOW));
    if (!store.ok) throw new Error(store.error.kind);
    const fake = new FakeTracker(STATES);
    passReadyCards(store.value, fake, "Todo");
    const { factory } = fakeFactory({ c: fake });
    store.value.replaceMilestoneSet("p", ["M1"]);
    store.value.replacePins("p", ["PIN-1"]);
    const inSet = { projectId: "P1", milestone: "M1", milestoneOrder: 1 };
    fake.put("X-1", "In Progress", "started", "", inSet);
    fake.put("B-1", "Todo", "blocks a started card", "", { ...inSet, createdAt: 5 });
    fake.put("U-1", "Todo", "older urgent", "", { ...inSet, priority: 1, createdAt: 1 });
    fake.put("PIN-1", "Todo", "pinned", "", { ...inSet, createdAt: 9 });
    fake.put("R-1", "Todo", "repair", repairDescription(), {
      projectId: "P1",
      milestone: "M9",
      milestoneOrder: 9,
      createdAt: 99,
      ...(focusEpics === undefined ? {} : {}),
    });
    if (repair) recordRepair(store.value, "p", "R-1");
    const open = openConnection(config, "p", { HOME: dir, K: "key" }, factory);
    if (!open.ok) throw new Error(open.error.kind);
    const cache = { store: store.value, clock: new FakeClock(NOW) };
    return { fake, store: store.value, open: open.value, cache };
  }

  test("a repair card is first before an older urgent card, a blocker and a pin, outside the milestone list", async () => {
    const w = readyWorld(true);
    await w.fake.addBlocks(LinearId.parse("B-1"), LinearId.parse("X-1"));
    const ready = await listCards(w.cache, w.open, true);
    expect(ready.ok && ready.value.map((c) => c.id)).toEqual(["R-1", "B-1", "PIN-1", "U-1"]);
  });

  test("the same card with no repair record is outside the milestone list and not picked", async () => {
    const w = readyWorld(false);
    const ready = await listCards(w.cache, w.open, true);
    expect(ready.ok && ready.value.map((c) => c.id)).not.toContain("R-1");
  });

  test("the pick order of stopped cards puts it first too", async () => {
    const w = readyWorld(true);
    const read = await readOpenCards(w.cache, w.open);
    if (!read.ok) throw new Error("no read");
    const ordered = await read.value.order(["U-1", "PIN-1", "X-1", "R-1"]);
    expect(ordered.ok && ordered.value[0]).toBe("R-1");
  });

  test("neither the milestone list nor the focus steps refuse it; each other card is refused as before", () => {
    const card = { id: LinearId.parse("R-1"), milestone: "M9" };
    const list: { milestoneList: string[]; rankKeys: RankKey[] } = {
      milestoneList: ["M1"],
      rankKeys: ["started"],
    };
    expect(focusRefusal(list, card)).not.toBeNull();
    expect(focusRefusal({ ...list, repairCards: new Set(["R-1"]) }, card)).toBeNull();
    expect(
      focusRefusal(
        { ...list, repairCards: new Set(["R-1"]) },
        { ...card, id: LinearId.parse("R-2") },
      ),
    ).not.toBeNull();
    const epics = { focusEpics: ["E-1"] };
    expect(focusRefusal(epics, card)).not.toBeNull();
    expect(focusRefusal({ ...epics, repairCards: new Set(["R-1"]) }, card)).toBeNull();
  });
});

// ---- the start pass -------------------------------------------------------------------------

const SID = (n: number) => `00000000-0000-4000-8000-0000000000${String(n).padStart(2, "0")}`;

type StartOpts = {
  /** The Engineer slots of the one worker. */
  slots?: number;
  /** The project whose repair card exists: `p` or `q`. */
  repairIn?: "p" | "q";
  /** Automatic start is off for this project. */
  autoSpawnOff?: "p" | "q";
  /** A running Engineer of `X-1` holds one slot of project p. */
  started?: boolean;
};

/** Two projects on one worker; every card has a spec PASS; the repair card is R-1 in the milestone M9. */
function startWorld(o: StartOpts = {}) {
  const dir = tempDir();
  const keyFile = join(dir, "linear.key");
  writeFileSync(keyFile, "key\n");
  const conn = (name: string): NonNullable<Config["connections"]>[string] => ({
    kind: "linear",
    workspace: name,
    team: "A",
    api_key_env: "K",
    states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
  });
  const machines: NonNullable<Config["machines"]> = {
    hq: { slots: 4 },
    w1: {
      slots: o.slots ?? 2,
      ssh: { host: "h", user: "u", key: "/k" },
      repos: { p: ["/w1/p"], q: ["/w1/q"] },
    },
  };
  const config: Config = {
    linear: { key_file: keyFile },
    connections: { c1: conn("w1"), c2: conn("w2") },
    projects: {
      p: {
        repo: "/r1",
        connection: "c1",
        ...(o.autoSpawnOff === "p" ? { tick: { auto_spawn: false } } : {}),
      },
      q: {
        repo: "/r2",
        connection: "c2",
        ...(o.autoSpawnOff === "q" ? { tick: { auto_spawn: false } } : {}),
      },
    },
    tick: { auto_spawn: true },
    machines,
    maxEngineers: 4,
    rank: { keys: ["started"] },
  };
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const fakes = { p: new FakeTracker(STATES), q: new FakeTracker(STATES) };
  const { factory } = fakeFactory({ c1: fakes.p, c2: fakes.q });
  const runner = new StubRunner();
  const inSet = { projectId: "P1", milestone: "M1", milestoneOrder: 1 };
  store.replaceMilestoneSet("p", ["M1"]);
  store.replaceMilestoneSet("q", ["M1"]);
  const put = (project: "p" | "q", id: string, state: string, extra = {}) => {
    const text = id === "R-1" ? repairDescription() : "";
    fakes[project].put(id, state, `card ${id}`, text, { ...inSet, ...extra });
    if (state === "Todo") specPass(store, id, text);
  };
  put("p", "P-1", "Todo", { priority: 1, createdAt: 1 });
  if (o.started === true) {
    put("p", "X-1", "In Progress");
    put("p", "B-1", "Todo", { createdAt: 5 });
    store.replacePins("p", ["PIN-1"]);
    put("p", "PIN-1", "Todo", { createdAt: 9 });
    insertOpen(store, {
      session_id: SID(1),
      name: "eng:X-1",
      role: "engineer",
      card_id: "X-1",
      project: "p",
      machine: "w1",
      runtime: "fake",
      handle: "h",
      cwd: "/w1/p-1",
      status: "running",
      started_at: NOW,
    });
    runner.status_.set(SID(1), "running");
  }
  if (o.repairIn !== undefined) {
    put(o.repairIn, "R-1", "Todo", { milestone: "M9", milestoneOrder: 9, createdAt: 99 });
    recordRepair(store, o.repairIn, "R-1");
  }
  addLiveTl(store, ["p", "q"], clock.now(), runner);
  const life: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    machines,
    maxEngineers: 4,
    clock,
    lockDir: join(dir, "locks"),
    rolesDir: tempDir(),
    ensure: async () => ok(undefined),
  };
  const spawned: string[] = [];
  const calls = new TickCalls(clock, { rowsMs: 1000 });
  calls.holdBack(1);
  const ctx: TickCtx = {
    config,
    tracker: calls.tracker(factory),
    unlocked: async (body) => body(),
    lockLost: null,
    store,
    life,
    version: "0.0.0",
    env: { HOME: dir, K: "key" },
    calls,
    seams: {
      scan: async () => ({ exitCode: 0, stdout: JSON.stringify({ rows: [] }), stderr: "" }),
      raiseCap: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      spawn: async (argv: readonly string[]) => {
        const card = String(argv[3]);
        spawned.push(card);
        // The started Engineer holds its slot, as a real spawn leaves a running row.
        const n = 10 + spawned.length;
        insertOpen(store, {
          session_id: SID(n),
          name: `eng:${card}`,
          role: "engineer",
          card_id: card,
          project: "p",
          machine: "w1",
          runtime: "fake",
          handle: "h",
          cwd: `/w1/p-${n}`,
          status: "running",
          started_at: NOW,
        });
        runner.status_.set(SID(n), "running");
        return { exitCode: 0, stdout: "", stderr: "" };
      },
      worker: {
        live: async () => {
          throw new Error("no worker");
        },
        stopUnit: async () => {
          throw new Error("no worker");
        },
      },
    },
    escalation: { to: [], afterTicks: 1 },
    tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  };
  /** One pass of the start steps of every project, in the order of the pass. */
  const pass = async () => {
    const fresh = new TickCalls(clock, { rowsMs: 1000 });
    fresh.holdBack(1);
    const c: TickCtx = { ...ctx, calls: fresh, tracker: fresh.tracker(factory) };
    const steps = passSteps(c, config, fresh).filter((st) => st.name.startsWith("project:"));
    await runSteps(c, steps);
  };
  return { store, spawned, pass, runner, clock, put };
}

describe("the start of the repair card", () => {
  beforeAll(() => setBareIdCompat(true));
  afterAll(() => setBareIdCompat(true));

  test("it starts before an older urgent card, a blocker, a pinned card and outside the milestone list", async () => {
    const w = startWorld({ repairIn: "p", started: true, slots: 2 });
    await w.pass();
    expect(w.spawned).toEqual(["R-1"]);
    // No running Engineer is stopped.
    expect(w.store.newestEngineerSession("X-1")?.status).toBe("running");
  });

  test("without the record the same card is outside the milestone list and does not start", async () => {
    const w = startWorld({ started: true, slots: 2 });
    w.put("p", "R-1", "Todo", { milestone: "M9", milestoneOrder: 9 });
    await w.pass();
    expect(w.spawned).not.toContain("R-1");
  });

  test("it starts with no preflight run", async () => {
    const w = startWorld({ repairIn: "p", slots: 1 });
    await w.pass();
    expect(w.spawned).toEqual(["R-1"]);
    expect(w.store.eventsOfKind("preflight.started")).toEqual([]);
    expect(w.store.eventsOfKind("preflight.result")).toEqual([]);
  });

  test("it takes the one free slot before a project that is earlier in the pass", async () => {
    const w = startWorld({ repairIn: "q", slots: 1 });
    await w.pass();
    expect(w.spawned).toEqual(["R-1"]);
  });

  test("with no free slot it takes the next free slot, not the ready card of the earlier project", async () => {
    const w = startWorld({ repairIn: "q", slots: 1, started: true });
    await w.pass();
    expect(w.spawned).toEqual([]);
    w.store.recordSessionExit(SID(1), null);
    w.runner.status_.delete(SID(1));
    await w.pass();
    expect(w.spawned).toEqual(["R-1"]);
  });

  test("automatic start off and a park still hold it", async () => {
    const off = startWorld({ repairIn: "q", slots: 2, autoSpawnOff: "q" });
    await off.pass();
    expect(off.spawned).not.toContain("R-1");
    const parked = startWorld({ repairIn: "q", slots: 2 });
    recordPark(parked.store, {
      card: "R-1",
      project: "q",
      reason: "hold",
      by: "operator",
      until: null,
      role: "owner",
    });
    await parked.pass();
    expect(parked.spawned).not.toContain("R-1");
  });
});

// ---- the groom ------------------------------------------------------------------------------

const CARD_TEXT = [
  "## Goal",
  "",
  "Do the thing.",
  "",
  "## Acceptance criteria",
  "",
  "C1 | kind: unit | assert: The thing is done.",
  "",
].join("\n");

function groomWorld(floor = 2) {
  const dir = tempDir();
  const config: Config = {
    connections: {
      c: {
        kind: "linear",
        workspace: "w",
        team: "A",
        api_key_env: "K",
        states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
      },
    },
    projects: { p: { repo: "/r", connection: "c" } },
    machines: { hq: { slots: 4 } },
    tick: { ready_floor: floor },
  };
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const fake = new FakeTracker(STATES);
  passReadyCards(store, fake, "Todo");
  const { factory } = fakeFactory({ c: fake });
  const reviewed: string[] = [];
  const seams: GroomSeams = {
    review: async (card) => {
      reviewed.push(card);
      const text = fake.descriptions.get(card) ?? "";
      specPass(store, card, text);
      return { kind: "PASS", round: 1, findings: "VERDICT: PASS", sha: sha256(text) };
    },
    classify: async () => ({ ok: true, twoGoals: false, goalQuestion: false }),
    write: async () => ({ ok: false, reason: "no writer" }),
    readFile: async () => null,
  };
  const ctx: SlotCtx = {
    config,
    env: { HOME: dir, K: "key" },
    tracker: factory,
    store,
    life: { clock },
    unlocked: <T>(body: () => Promise<T>) => body(),
    lockLost: null,
    seams: { spawn: async () => ({ exitCode: 0, stdout: "", stderr: "" }) },
    failed: false,
    tally: newTally(),
    groom: seams,
    groomUnits: fakeUnits((unitDir) => runGroomUnit(unitDir, seams)),
    tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
  };
  const put = (id: string, state: string, text = CARD_TEXT, extra = {}) =>
    fake.put(id, state, `card ${id}`, text, {
      projectId: "P1",
      milestone: "M1",
      milestoneOrder: 1,
      rank: 1,
      ...extra,
    });
  const settle = () => quiet(ctx, () => groomPass(ctx, "p"), "p");
  return { ctx, store, fake, reviewed, put, settle };
}

describe("the groom of the repair card", () => {
  const open = (card: string): GroomState => ({
    project: "p",
    card,
    sha: "x",
    started_at: NOW,
    writer_rounds: 0,
    failures: 0,
    changes: 0,
    reviews: 0,
    writers: 0,
    classifies: 0,
    input_tokens: 0,
    output_tokens: 0,
    cost_usd: 0,
    status: "open",
    phase: "review",
    findings: "",
    origin: "backlog",
    discarded: "",
    todo: false,
  });

  test("it picks the repair card while the groom of another card is open and ends that groom", async () => {
    const w = groomWorld();
    w.put("A-1", "Backlog");
    w.put("R-1", "Backlog", repairDescription(), { milestone: "M9", milestoneOrder: 9, rank: 9 });
    writeGroom(w.store, open("A-1"));
    recordRepair(w.store, "p", "R-1");
    await w.settle();
    expect(w.reviewed).toEqual(["R-1"]);
    expect(w.fake.cards.get("R-1")?.state.name).toBe("Todo");
    // The groom of A-1 ended with no exit record and no message; A-1 can be picked again later.
    expect(w.store.eventsOfKind("groom.exit")).toEqual([]);
    const ended = w.store
      .eventsOfKind("groom.step")
      .filter((e) => e.data.card === "A-1" && e.data.step === "ended");
    expect(ended).toHaveLength(1);
    expect(w.fake.cards.get("A-1")?.state.name).toBe("Backlog");
  });

  test("it picks the repair card when the ready count is at the floor", async () => {
    const w = groomWorld(2);
    w.put("T-1", "Todo");
    w.put("T-2", "Todo");
    w.put("T-3", "Todo");
    w.put("A-1", "Backlog");
    w.put("R-1", "Backlog", repairDescription(), { milestone: "M9", milestoneOrder: 9, rank: 9 });
    recordRepair(w.store, "p", "R-1");
    await w.settle();
    // Only the repair card is groomed: the other Backlog card waits for a ready count below the floor.
    expect(w.reviewed).toEqual(["R-1"]);
    expect(readGroom(w.store, "p")?.status).toBe("closed");
  });

  test("with no repair record a card at the floor is not groomed", async () => {
    const w = groomWorld(2);
    w.put("T-1", "Todo");
    w.put("T-2", "Todo");
    w.put("T-3", "Todo");
    w.put("R-1", "Backlog", repairDescription());
    await w.settle();
    expect(w.reviewed).toEqual([]);
  });
});

// ---- verify and ship -------------------------------------------------------------------------

const HEAD = "a".repeat(40);
const TREE = "c".repeat(40);
const BASE = "b".repeat(40);
const STAGES: VerifyStage[] = ["static", "full"];
const TRACKED = ["src/a.ts", T1];

/** The answers of the git stub of the verify rig. */
function gitStub(args: string[], root: string): { out: string; code: number } {
  const verb = args[0];
  if (verb === "merge-base") return { out: BASE, code: 0 };
  if (verb === "ls-tree") return { out: TRACKED.join("\0"), code: 0 };
  if (verb === "diff") return { out: "src/a.ts\0", code: 0 };
  if (verb !== "rev-parse") return { out: "", code: 0 };
  if (args.includes("--show-toplevel")) return { out: root, code: 0 };
  if (args.includes("--git-common-dir")) return { out: join(root, ".git"), code: 0 };
  if (args.includes("--quiet")) return { out: "", code: 0 };
  if (!args.includes("HEAD^{tree}")) return { out: HEAD, code: 0 };
  return { out: args.includes("HEAD") ? `${HEAD}\n${TREE}` : TREE, code: 0 };
}

const realSpawn: unknown = Reflect.get(Bun, "spawn");

describe("verify of the repair card", () => {
  afterAll(() => {
    Reflect.set(Bun, "spawn", realSpawn);
  });

  function rig() {
    const root = tempDir("repair-verify-");
    mkdirSync(join(root, ".devd"), { recursive: true });
    writeFileSync(
      join(root, ".devd", "config.json"),
      JSON.stringify({
        lint: ["stub-lint"],
        test: ["stub-test"],
        test_report: ".devd/junit.xml",
        verify: {
          targeted_cmd: "stub-targeted {files}",
          test_globs: ["test/**/*.test.ts"],
          affected_cmd: "stub-affected {files}",
          fix_check_cmd: "stub-proof {files}",
        },
      }),
    );
    const stream = (t: string) =>
      new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new TextEncoder().encode(t));
          c.close();
        },
      });
    Reflect.set(Bun, "spawn", (argv: string[]) => {
      const [cmd = "", ...args] = argv;
      let out = "";
      let errText = "";
      let code = 0;
      if (cmd === "git") {
        const g = gitStub(args, root);
        out = g.out;
        code = g.code;
      } else if (cmd === "stub-affected") out = `${T1}\n`;
      else if (cmd === "stub-targeted") {
        code = 1;
        errText = `${T1}:\n(fail) case\n`;
      }
      return {
        pid: 2_147_483_646,
        stdin: { write() {}, end() {} },
        stdout: stream(out),
        stderr: stream(errText),
        exited: Promise.resolve(code),
        exitCode: code,
        signalCode: null,
      };
    });
    const dir = tempDir("repair-verify-home-");
    const clock = new FakeClock(1_000);
    const opened = Store.open(join(dir, "devd.db"), clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    const store = opened.value;
    const deps: BaseRedDeps = {
      store,
      repo: REPO,
      runner: async (_commit, ids) => ({ kind: "done", failed: [...ids] }),
      isAncestor: async () => true,
    };
    const checkPath = join(root, "check.json");
    writeFileSync(checkPath, JSON.stringify({ no_behaviour: "a docs change" }));
    const verify = (card: string) =>
      verifyCard(
        { card: CardId.parse(card), cwd: root, stage: "static", checkPath },
        {
          clock,
          logger: new MemoryLogger(clock),
          env: {},
          store,
          lockDir: join(root, "locks"),
          notice: () => {},
          reviewPassed: async () => true,
          baseRed: async (at) => baseRedReply(deps, at),
        },
      );
    return { store, verify };
  }

  test("a failed run on a red test counts a failed verify and holds nothing; another card is held", async () => {
    const r = rig();
    recordRepair(r.store, "p", "A-1", REPO);
    const own = await r.verify("A-1");
    expect(own.error?.kind).toBe("targeted-failed");
    expect(r.store.baseRedHoldOf("A-1")).toBeNull();
    expect(r.store.eventsOfKind("verify.held")).toEqual([]);
    expect(r.store.eventsOfKind("verify.attempt")).toHaveLength(1);
    // Another card on the same base is held as before.
    const other = await r.verify("A-2");
    expect(other.error?.kind).toBe("main-red");
    expect(r.store.baseRedHoldOf("A-2")?.check_id).toBe(T1);
  });
});

const POSITIONAL = (rest: readonly string[]) => rest.filter((a) => !a.startsWith("--"));

/** The code host of a ship that never reaches a pull request. */
function deadHost() {
  const unused: CodeHostError = { kind: "request-failed", detail: "unused" };
  const unread: Unreadable = { kind: "unreadable", detail: "unused" };
  return {
    findPr: async () => err(unused),
    openPr: async () => err(unused),
    prState: async () => unread,
    checksAt: async () => unread,
    branchRules: async () => unread,
    branchProtection: async () => unread,
    merge: async () => err(unused),
  };
}

/** The git answers of a ship of one commit on `BASE`; each push is kept. */
function shipGit(root: string, card: string, pushes: string[][]) {
  const answers: Record<string, string> = {
    "symbolic-ref": `devd/${card}`,
    config: REPO,
    remote: REPO,
    diff: "d",
    log: "Add the greeting\n\nThe card adds it.\n",
  };
  const revParse = (rest: readonly string[]): string => {
    if (rest.includes("--show-toplevel")) return root;
    if (rest.includes("--git-common-dir")) return join(root, ".git");
    return POSITIONAL(rest)
      .map((r) => (r.endsWith("^{tree}") ? TREE : HEAD))
      .join("\n");
  };
  const answer = (cmd: string, rest: readonly string[]): { out: string; code: number } => {
    if (cmd === "rev-parse") return { out: revParse(rest), code: 0 };
    if (cmd === "log" && rest.includes("--reverse"))
      return { out: `${HEAD}\x1fAdd the greeting\n\nThe card adds it.\n\x1e`, code: 0 };
    if (cmd === "merge-base") return { out: BASE, code: 0 };
    return { out: answers[cmd] ?? "", code: 0 };
  };
  return async (req: { readonly args: readonly string[] }) => {
    if (req.args[0] === "push") pushes.push([...req.args]);
    const [cmd = "", ...rest] = req.args;
    const res = answer(cmd, rest);
    return ok({ exitCode: res.code, stdout: res.out, stderr: "" });
  };
}

describe("ship of the repair card", () => {
  async function ship(card: "A-1" | "A-2", repair: boolean) {
    const root = tempDir("repair-ship-");
    const home = tempDir("repair-ship-home-");
    mkdirSync(join(root, ".devd"), { recursive: true });
    writeFileSync(
      join(root, ".devd", "config.json"),
      JSON.stringify({
        lint: ["stub-lint"],
        test: ["stub-test"],
        test_report: ".devd/junit.xml",
        ship_mode: "direct",
      }),
    );
    const clock = new FakeClock(1_000);
    const opened = Store.open(join(home, "devd.db"), clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    const store = opened.value;
    store.openBaseRedRow(REPO, BASE, T1, "");
    if (repair) recordRepair(store, "p1", "A-1", REPO);
    const id = CardId.parse(card);
    for (const stage of STAGES)
      store.putVerification(
        {
          card_id: id,
          base_commit: BASE,
          tree_id: TREE,
          passed: true,
          verified_at: 1,
          result: { passed: true },
        },
        stage,
      );
    store.recordReviewVerdict({
      card_id: card,
      base_commit: BASE,
      head_tree: TREE,
      round: 1,
      verdict: "PASS",
      findings: "[]",
    });
    const tracker = new FakeTracker([
      { id: "s-progress", name: "In Progress" },
      { id: "s-review", name: "In Review" },
      { id: "s-done", name: "Done" },
      { id: "s-todo", name: "Todo" },
    ]);
    tracker.put(card, "In Progress", "Add a greeting", "Say hello.");
    const access = openConnection(
      {
        connections: {
          one: {
            kind: "linear",
            workspace: "personal",
            team: "A",
            api_key_env: "DEVD_TEST_KEY_ONE",
            states: {
              ready: "Todo",
              in_progress: "In Progress",
              in_review: "In Review",
              done: "Done",
            },
          },
        },
        projects: { p1: { repo: "example-handle2/one", connection: "one" } },
      },
      "p1",
      { DEVD_TEST_KEY_ONE: "sentinel-value-one" },
      fakeFactory({ one: tracker }).factory,
    );
    if (!access.ok) throw new Error(access.error.kind);
    const pushes: string[][] = [];
    const git = shipGit(root, card, pushes);
    const host = deadHost();
    try {
      const outcome = await shipCard(
        { card: LinearId.parse(card), cwd: root, repo: "example-handle2/one" },
        {
          store,
          clock,
          logger: new MemoryLogger(clock),
          git,
          host: () => host,
          tracker: access.value,
          lockDir: join(home, "locks"),
          deadlineMs: 30_000,
          startDeadline: (ms: number) => clockDeadline(new FakeClock(0), ms),
        },
      );
      return { outcome, pushes };
    } finally {
      store.close();
    }
  }

  test("the repair card lands while the incident is open", async () => {
    const r = await ship("A-1", true);
    expect(r.outcome).toEqual({ kind: "merged" });
    expect(r.pushes).toHaveLength(1);
  });

  test("another card on the same base is held at ship", async () => {
    const r = await ship("A-2", true);
    expect(r.outcome).toMatchObject({ kind: "held", reason: "main-red" });
    expect(r.pushes).toHaveLength(0);
  });
});

describe("a repair card that is closed while main stays red, and a failed green comment", () => {
  test("a canceled repair card is replaced by a new one while the incident is open", async () => {
    const w = world();
    w.red(REPO, A, T1);
    await w.step();
    const first = openRepairs(w.store)[0]?.card ?? "";
    expect(first).not.toBe("");
    await w.fake.setState(LinearId.parse(first), "s-canceled");
    await w.step();
    expect(w.creates()).toHaveLength(2);
    expect(openRepairs(w.store)).toHaveLength(1);
    expect(openRepairs(w.store)[0]?.card).not.toBe(first);
    // The new card is open: the next pass files and comments nothing more.
    await w.step();
    expect(w.creates()).toHaveLength(2);
    expect(w.comments()).toHaveLength(0);
  });

  test("a failed green comment keeps the record open and the next pass writes it once", async () => {
    const w = world();
    w.red(REPO, A, T1);
    await w.step();
    w.store.releaseBaseRed(REPO, T1, GREEN);
    w.fake.failOps.add("comment");
    await w.step();
    expect(openRepairs(w.store)).toHaveLength(1);
    w.fake.failOps.delete("comment");
    await w.step();
    expect(openRepairs(w.store)).toEqual([]);
    await w.step();
    expect(w.comments().filter((c) => c.op === "comment" && c.body.includes(GREEN))).toHaveLength(
      2,
    );
  });

  test("the repair card is told apart by its stored key, with the namespace", async () => {
    setBareIdCompat(false);
    try {
      const w = world();
      w.red(REPO, A, T1);
      await w.step();
      expect(repairCardOf(w.store, REPO)).toBe("w_FAKE-100");
      expect(isRepairOf(w.store, REPO, "w_FAKE-100")).toBe(true);
      expect(isRepairOf(w.store, REPO, "other_FAKE-100")).toBe(false);
      expect(isRepairOf(w.store, REPO, "FAKE-100")).toBe(false);
    } finally {
      setBareIdCompat(true);
    }
  });
});

describe("a green comment that the tracker took but answered badly", () => {
  test("the next pass finds the comment on the card and writes no second one", async () => {
    const w = world();
    w.red(REPO, A, T1);
    await w.step();
    w.store.releaseBaseRed(REPO, T1, GREEN);
    // The first pass writes the comment, then the record does not end: its answer is lost.
    const real = w.fake.comment.bind(w.fake);
    let lost = true;
    w.fake.comment = async (id, body) => {
      const said = await real(id, body);
      if (lost && said.ok) {
        lost = false;
        return { ok: false, error: { kind: "request-failed", detail: "answer lost" } };
      }
      return said;
    };
    await w.step();
    expect(openRepairs(w.store)).toHaveLength(1);
    await w.step();
    expect(openRepairs(w.store)).toEqual([]);
    const card = await w.fake.card(LinearId.parse("FAKE-100"));
    expect(card.ok && card.value.comments.filter((c) => c.includes(GREEN))).toHaveLength(1);
  });
});
