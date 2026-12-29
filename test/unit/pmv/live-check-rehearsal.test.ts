/**
 * A verifier rehearses each live check of a card before its code review. A live check is a
 * `post-deploy` criterion with the actor `verifier`. The review refuses while a live check has no
 * current rehearsal that could run; the refusal uses no review round. The flow through the real
 * CLI and a real repo is in test/integration/pmv/live-check-rehearsal-flow.test.ts.
 */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { readCriteria } from "../../../src/core/card-criteria.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import type { RehearsalEntry } from "../../../src/pmv/rehearsal.ts";
import type { WaitStop } from "../../../src/tick/open-wait.ts";
import { newTally } from "../../../src/tick/pass.ts";
import { readLocal } from "../../../src/tick/wait-condition.ts";
import { wakeText } from "../../../src/tick/wait-stop.ts";
import { tempDir } from "../../helpers/tmp.ts";

const LIVE = (run: string, extra = "") =>
  `C2 | kind: post-deploy | actor: verifier | host: hq | run: \`${run}\` | output: /var/proofs/live-out.txt | assert: The live check runs.${extra}`;
const TEXT = (run = "bun scripts/live.ts --out /var/proofs/live") =>
  `The app greets.\n\n## Acceptance criteria\nC1 | kind: pre-merge | assert: It greets.\n${LIVE(run)}`;

/** The module under test, loaded here so a base without it fails by assertion. */
async function rehearsal() {
  const mod = await import("../../../src/pmv/rehearsal.ts").catch(() => null);
  expect(mod?.gateRehearsal).toBeDefined();
  if (mod === null) throw new Error("no rehearsal module");
  return mod;
}

/** A store with the Engineer session of card A-1, running or gone. */
function world(status: "running" | "gone" = "running") {
  const dir = tempDir("rehearsal-store-");
  const clock = new FakeClock(1_800_000_000_000);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.insertSession({
    session_id: "00000000-0000-4000-8000-000000000001",
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p1",
    machine: "hq",
    runtime: "fake",
    handle: "h",
    cwd: dir,
    status,
    started_at: 1_000,
  });
  return { store, clock };
}

/** The open stop of the Engineer for the `rehearsal` condition of card A-1. */
const stopOf = (session: string): WaitStop => ({
  id: 1,
  at: 0,
  session,
  card: "A-1",
  project: "p1",
  until: null,
  reason: "r",
  rule: "waiting",
  condition: { kind: "rehearsal", ref: "A-1" },
  started: 0,
  hand: false,
  exited: true,
});

describe("what makes a rehearsal result current", () => {
  const stamp = (hash: string, files: Record<string, string> = {}) => ({ n: 2, hash, files });

  const input = (checks: ReturnType<typeof stamp>[]) => ({
    card: "A-1",
    session: "00000000-0000-4000-8000-000000000001",
    checks,
    commits: [{ repo: null, commit: "c0ffee" }],
    frame: "frame-1",
  });

  test("a change of the criterion or of a named file needs a new rehearsal; another file does not", async () => {
    const m = await rehearsal();
    const { store } = world();
    const base = stamp("h1", { "scripts/live.ts": "blob-1" });
    expect(m.gateRehearsal(store, input([base])).state).toBe("requested");
    const request = m.newestRequest(store, "A-1");
    if (request === null) throw new Error("no request");
    m.recordResult(store, request, "report", "s", [
      { n: 2, verdict: "CAN_RUN", evidence: "ran", untested: [] },
    ]);
    expect(m.gateRehearsal(store, input([base])).state).toBe("ready");
    // The object ids of files that the run line does not name are not part of the stamp.
    expect(
      m.gateRehearsal(store, input([stamp("h1", { "scripts/live.ts": "blob-1" })])).state,
    ).toBe("ready");
    expect(
      m.gateRehearsal(store, input([stamp("h2", { "scripts/live.ts": "blob-1" })])).state,
    ).toBe("requested");
    const changed = m.gateRehearsal(store, input([stamp("h1", { "scripts/live.ts": "blob-2" })]));
    expect(changed.state).toBe("requested");
  });

  test("a result with no report and a SETUP keep the refusal; no-report asks again", async () => {
    const m = await rehearsal();
    const { store } = world();
    const base = stamp("h1");
    m.gateRehearsal(store, input([base]));
    const request = m.newestRequest(store, "A-1");
    if (request === null) throw new Error("no request");
    m.recordResult(store, request, "no-report", "s", []);
    // Its condition holds, so the Engineer is resumed.
    const stop = stopOf("s");
    const read = readLocal(store, 1, stop);
    expect(read?.state).toBe("satisfied");
    expect(m.gateRehearsal(store, input([base])).state).toBe("requested");
    const second = m.newestRequest(store, "A-1");
    if (second === null) throw new Error("no request");
    m.recordResult(store, second, "report", "s", [
      { n: 2, verdict: "SETUP", evidence: "e", cause: "the key is not set", untested: [] },
    ]);
    const gate = m.gateRehearsal(store, input([base]));
    expect(gate.state).toBe("setup");
    expect(m.gateText("A-1", gate)).toContain("the key is not set");
    expect(m.failedTries(store, "A-1", "frame-1", [base])).toEqual({ same: 2, all: 2 });
  });

  test("a report is checked: a missing entry, a repeat and a SETUP with no cause are refused", async () => {
    const m = await rehearsal();
    const good = { n: 2, verdict: "CAN_RUN", evidence: "ran", reached_end: true };
    expect(m.checkRehearsalReport({ criteria: [good] }, [2]).ok).toBe(true);
    expect(m.checkRehearsalReport({ criteria: [] }, [2]).ok).toBe(false);
    expect(m.checkRehearsalReport({ criteria: [good, good] }, [2]).ok).toBe(false);
    expect(
      m.checkRehearsalReport({ criteria: [{ n: 2, verdict: "SETUP", evidence: "e" }] }, [2]).ok,
    ).toBe(false);
    expect(m.checkRehearsalReport({ criteria: [{ ...good, verdict: "PASS" }] }, [2]).ok).toBe(
      false,
    );
  });

  test("the wake text of the Engineer names the cause and the untested list", async () => {
    const m = await rehearsal();
    const { store } = world();
    m.gateRehearsal(store, input([stamp("h1")]));
    const request = m.newestRequest(store, "A-1");
    if (request === null) throw new Error("no request");
    m.recordResult(store, request, "report", "s", [
      {
        n: 2,
        verdict: "SETUP",
        evidence: "spawn refused",
        cause: "no spawn for a verifier",
        untested: ["the host"],
      },
    ]);
    const row = store.getSession("00000000-0000-4000-8000-000000000001");
    if (row === null) throw new Error("no session");
    const stop = stopOf(row.session_id);
    const text = wakeText({ store }, row, stop, "rehearsal");
    expect(text).toContain("no spawn for a verifier");
    expect(text).toContain("the host");
  });
});

describe("the tick start and its limit", () => {
  const config = Config.parse({
    connections: {
      one: {
        kind: "linear",
        workspace: "personal",
        team: "A",
        api_key_env: "K",
        states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
      },
    },
    projects: { p1: { repo: "/repo", connection: "one" } },
  });
  const ctxOf = (store: Store) => ({ store, config, failed: false, tally: newTally() });
  const SETUP_ENTRY: RehearsalEntry[] = [
    { n: 2, verdict: "SETUP", evidence: "e", cause: "c", untested: [] },
  ];

  async function modules() {
    const m = await rehearsal();
    const tick = await import("../../../src/tick/rehearsal.ts").catch(() => null);
    expect(tick?.rehearsals).toBeDefined();
    if (tick === null) throw new Error("no tick module");
    return { m, tick };
  }

  test("a request starts once the Engineer has stopped, and an ended session with no report gets a result", async () => {
    const { m, tick } = await modules();
    const running = world("running");
    m.gateRehearsal(running.store, {
      card: "A-1",
      session: "00000000-0000-4000-8000-000000000001",
      checks: [{ n: 2, hash: "h", files: {} }],
      commits: [{ repo: null, commit: "c0ffee" }],
      frame: "f",
    });
    const starts: number[] = [];
    const start = async (request: { id: number }) => {
      starts.push(request.id);
      return true;
    };
    await tick.rehearsals(ctxOf(running.store), "p1", start);
    expect(starts).toEqual([]);

    const gone = world("gone");
    m.gateRehearsal(gone.store, {
      card: "A-1",
      session: "00000000-0000-4000-8000-000000000001",
      checks: [{ n: 2, hash: "h", files: {} }],
      commits: [{ repo: null, commit: "c0ffee" }],
      frame: "f",
    });
    await tick.rehearsals(ctxOf(gone.store), "p1", start);
    expect(starts).toHaveLength(1);
    // The session of the rehearsal ended and reported nothing.
    const request = m.newestRequest(gone.store, "A-1");
    if (request === null) throw new Error("no request");
    gone.store.insertSession({
      session_id: "00000000-0000-4000-8000-000000000002",
      name: "ver:A-1",
      role: "engineer",
      card_id: "A-1",
      project: "p1",
      machine: "hq",
      runtime: "fake",
      handle: "h2",
      cwd: "/w",
      status: "gone",
      started_at: 2_000,
      verifier: true,
    });
    gone.store.appendEvent("rehearsal.started", {
      card: "A-1",
      request: request.id,
      session: "00000000-0000-4000-8000-000000000002",
    });
    await tick.rehearsals(ctxOf(gone.store), "p1", start);
    expect(m.resultOf(gone.store, "A-1", request.id)?.ended).toBe("no-report");
    expect(starts).toHaveLength(1);
  });

  test("after 3 failed tries of one frame no fourth starts and the tech lead gets one ask", async () => {
    const { m, tick } = await modules();
    const w = world("gone");
    const open = () =>
      w.store.appendEvent("rehearsal.requested", {
        card: "A-1",
        session: "00000000-0000-4000-8000-000000000001",
        checks: [{ n: 2, hash: "h", files: {} }],
        commits: [{ repo: null, commit: "c0ffee" }],
        frame: "same-frame",
      });
    for (let i = 0; i < 3; i++) {
      open();
      const request = m.newestRequest(w.store, "A-1");
      if (request === null) throw new Error("no request");
      m.recordResult(w.store, request, "report", "s", SETUP_ENTRY);
    }
    open();
    const starts: number[] = [];
    const start = async (request: { id: number }) => {
      starts.push(request.id);
      return true;
    };
    await tick.rehearsals(ctxOf(w.store), "p1", start);
    await tick.rehearsals(ctxOf(w.store), "p1", start);
    expect(starts).toEqual([]);
    const asks = w.store.listBlockers({ card: "A-1", all: true });
    expect(asks.filter((b) => b.cause === "rehearsal limit")).toHaveLength(1);
    // A change of the criteria by another than the Engineer starts the count again.
    w.store.appendEvent("rehearsal.requested", {
      card: "A-1",
      session: "00000000-0000-4000-8000-000000000001",
      checks: [{ n: 2, hash: "changed", files: {} }],
      commits: [{ repo: null, commit: "c0ffee" }],
      frame: "other-frame",
    });
    await tick.rehearsals(ctxOf(w.store), "p1", start);
    expect(starts).toHaveLength(1);
  });
});

describe("what the building Engineer may correct", () => {
  const base = TEXT();
  test("run, output and host of a live check pass", async () => {
    const m = await rehearsal();
    const next = base
      .replace(
        "`bun scripts/live.ts --out /var/proofs/live`",
        "`bun scripts/live.ts --out /var/proofs/other`",
      )
      .replace("/var/proofs/live-out.txt", "/var/proofs/other-out.txt")
      .replace("host: hq", "host: worker2");
    expect(m.correctionRefusal(base, next)).toBeNull();
    const [fix] = m.correctedChecks(readCriteriaOf(base), readCriteriaOf(next));
    expect(fix?.n).toBe(2);
    expect(fix?.before).toContain("--out /var/proofs/live");
    expect(fix?.after).toContain("--out /var/proofs/other");
  });

  test("assert, kind, actor, another line or an empty run are refused", async () => {
    const m = await rehearsal();
    const refused = [
      base.replace("The live check runs.", "The live check runs fast."),
      base.replace("actor: verifier", "actor: tick"),
      base.replace("C2 | kind: post-deploy", "C2 | kind: unit"),
      base.replace("The app greets.", "The app greets loudly."),
      base.replace(
        "C1 | kind: pre-merge | assert: It greets.",
        "C1 | kind: pre-merge | assert: It waves.",
      ),
      base.replace("run: `bun scripts/live.ts --out /var/proofs/live`", "run: ` `"),
      `${base}\n`,
    ];
    for (const text of refused) expect(m.correctionRefusal(base, text)).not.toBeNull();
  });
});

/** The records of a card text that the test wrote itself. */
function readCriteriaOf(text: string) {
  const read = readCriteria(text);
  if (!read.ok) throw new Error(read.error.problem);
  return read.value;
}
