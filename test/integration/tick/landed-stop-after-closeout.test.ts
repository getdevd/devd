/**
 * A landed Engineer on a worker whose closeout was posted by the real `devd card comment
 * --closeout` is stopped by the next real `devd tick`, and its slot starts a ready card in that
 * pass. Only the worker's reply to ssh is scripted.
 */
import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { ok, type Result } from "../../../src/core/result.ts";
import type { RunOutput } from "../../../src/core/run.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { StartRequest } from "../../../src/remote/start-request.ts";
import type { TransportError } from "../../../src/remote/transport.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeSessionRunner } from "../../helpers/fake-runner.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { ran } from "../../helpers/fake-transport.ts";
import { configuredWorker, routedTransport, startedReply } from "../../helpers/fake-worker.ts";
import { GitRepo } from "../../helpers/git-repo.ts";
import { addLiveTl } from "../../helpers/live-tl.ts";
import { fakeProbe, TEST_VERSION, whichAll, writeRepoConfig } from "../../helpers/preflight.ts";
import { passTodoCards, specPass } from "../../helpers/spec-pass.ts";
import { tempDir } from "../../helpers/tmp.ts";

setDefaultTimeout(60_000);

const TEXT = "What: a. Why: b. How: c. Next: d.";
const SSH = { host: "vm", user: "dev", key: "/k" };
const CARD_TEXT =
  "## Goal\n\ng\n\n## Acceptance criteria\n\nC1 | kind: e2e | actor: verifier | host: local | output: /var/proofs/proof.txt | assert: it works\n";

async function world(o: { slots: number; cards: number }) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  const repo = await GitRepo.create({ "README.md": "one\n" }, tempDir());
  writeRepoConfig(repo.dir);
  const keyFile = join(home, "linear.key");
  writeFileSync(keyFile, "key\n");
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      linear: { key_file: keyFile },
      claude_model: "claude-opus-5-5",
      machines: { hq: { slots: 4 }, w1: { slots: o.slots, ssh: SSH, repos: { p: ["/r/w1"] } } },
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
      projects: { p: { repo: repo.dir, connection: "c" } },
      tick: { auto_spawn: true },
      watchdog: { minutes: 0, idle_minutes: 0 },
    }),
  );
  const clock = new FakeClock(1_800_000_000_000);
  const tracker = new FakeTracker(
    ["Backlog", "Todo", "In Progress", "In Review", "Done"].map((name) => ({
      id: `s-${name}`,
      name,
    })),
  );
  const dbPath = join(home, ".devd", "devd.db");
  const opened = Store.open(dbPath, clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const putCard = tracker.put.bind(tracker);
  passTodoCards(tracker, (body) => body(opened.value));
  for (let i = 1; i <= o.cards; i++) tracker.put(`MOX-${i}`, "Todo", `Card ${i}`, CARD_TEXT);
  for (const [card, description] of tracker.descriptions)
    opened.value.saveCardText({
      card_id: LinearId.parse(card),
      connection: "c",
      title: tracker.cards.get(card)?.title ?? card,
      description,
      saved_at: clock.now(),
    });
  const leads = addLiveTl(opened.value, ["p"], clock.now());
  opened.value.close();
  const runner = new FakeSessionRunner(async () => ({ code: 0, out: "", err: "" }));
  for (const id of leads.status_.keys()) {
    runner.statusOf.set(id, ok("running"));
    runner.panes.set(id, "live");
  }
  Object.assign(runner, { probeLive: async () => ok(true) });
  const started: string[] = [];
  const attempts = new Set<string>();
  const ended = new Set<string>();
  const stopped: string[] = [];
  const quiet = (verb: string, stdin: string) => {
    const id: string = JSON.parse(stdin).session_id ?? "";
    const read =
      verb === "idle"
        ? { result: "ok", session_id: id, idle_s: 0 }
        : { result: "ok", session_id: id, quiet_s: 1, tool_running: false };
    return ran(0, JSON.stringify(read));
  };
  /** Every started session is running on the worker. */
  const scan = (stdin: string) => {
    const ids: string[] = (JSON.parse(stdin).session_ids ?? []).filter(
      (id: string) => !ended.has(id),
    );
    const sessions = ids.map((id) => ({
      session_id: id,
      status: {
        result: "running",
        session_id: id,
        name: `eng:${started[[...attempts].indexOf(id)]}`,
        handle: "h1",
        cwd: "/w1",
      },
      activity: { result: "ok", session_id: id, quiet_s: 1, tool_running: false },
      idle: { result: "ok", session_id: id, idle_s: 0 },
      pane: { result: "ok", text: "working" },
    }));
    return ran(0, JSON.stringify({ result: "ok", sessions }));
  };
  const start = (stdin: string): Result<RunOutput, TransportError> => {
    const req = StartRequest.parse(JSON.parse(stdin));
    // The worker keeps one session per attempt: a repeat of the same request is the same start.
    if (!attempts.has(req.attempt)) {
      attempts.add(req.attempt);
      runner.statusOf.set(req.attempt, ok("running"));
      runner.panes.set(req.attempt, "live");
      started.push(req.card);
    }
    const reply = startedReply({ name: `eng:${req.card}`, session_id: req.attempt });
    return ran(0, JSON.stringify(reply.ok ? reply.value : {}));
  };
  const live = () =>
    ran(
      0,
      JSON.stringify({
        result: "ok",
        sessions: [...attempts]
          .filter((id) => !ended.has(id))
          .map((id) => ({ session_id: id, name: `eng:${started[[...attempts].indexOf(id)]}` })),
        foreign: [],
        load1: 0.1,
        cores: 4,
        box: { n: attempts.size - ended.size, cap: 99 },
      }),
    );
  const status = (stdin: string) => {
    const id: string = JSON.parse(stdin).session_id;
    const result = ended.has(id) ? "stopped" : "running";
    const name = `eng:${started[[...attempts].indexOf(id)]}`;
    return ran(0, JSON.stringify({ result, session_id: id, name, handle: "h1", cwd: "/w1" }));
  };
  const stop = (stdin: string) => {
    const id: string = JSON.parse(stdin).session_id;
    ended.add(id);
    stopped.push(id);
    const name = `eng:${started[[...attempts].indexOf(id)]}`;
    return ran(0, JSON.stringify({ result: "stopped", session_id: id, name }));
  };
  const transport = routedTransport((call) => {
    const known = configuredWorker(call.argv, ["p"]);
    if (known !== undefined) return known;
    const [, , verb] = call.argv;
    const stdin = call.opts.stdin ?? "{}";
    const verbs: Record<string, () => Result<RunOutput, TransportError>> = {
      live,
      activity: () => quiet("activity", stdin),
      idle: () => quiet("idle", stdin),
      scan: () => scan(stdin),
      stop: () => stop(stdin),
      status: () => status(stdin),
      start: () => start(stdin),
    };
    return (verbs[verb ?? ""] ?? (() => ran(0, TEST_VERSION)))();
  });
  const deps: CliDeps = {
    clock,
    cwd: repo.dir,
    env: { HOME: home, K: "key", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
    out: () => {},
    err: () => {},
    which: whichAll,
    probe: fakeProbe(),
    version: TEST_VERSION,
    tracker: fakeFactory({ c: tracker }).factory,
    reviewer: () => {
      throw new Error("no reviewer");
    },
    verifyResults: storedVerifyResults,
    runner: () => runner,
    transport,
    git: gitRunner,
    codeHost: () => {
      throw new Error("no code host");
    },
    readStdin: async () => "",
  };
  /** Each call reopens the database, as a restarted `devd tick` does. */
  const engineers = () => {
    const r = Store.open(dbPath, clock);
    if (!r.ok) throw new Error(r.error.kind);
    const names = r.value
      .listSessions()
      .filter((s) => s.role === "engineer")
      .map((s) => s.name)
      .sort();

    r.value.close();
    return names;
  };
  return {
    home,
    events: (kind: string) => {
      const r = Store.open(dbPath, clock);
      if (!r.ok) throw new Error(r.error.kind);
      const rows = r.value.eventsOfKind(kind).map((e) => e.data);
      r.value.close();
      return rows;
    },
    started,
    engineers,
    tick: () => main(["tick"], deps),
    stopped,
    store: <T>(body: (s: Store) => T): T => {
      const r = Store.open(dbPath, clock);
      if (!r.ok) throw new Error(r.error.kind);
      try {
        return body(r.value);
      } finally {
        r.value.close();
      }
    },
    /** `devd card comment --closeout` as the Engineer session of the card, on HQ. */
    closeout: async (card: string, session: string) => {
      let errText = "";
      const code = await main(["card", "comment", card, TEXT, "--closeout", "--project", "p"], {
        ...deps,
        env: {
          ...deps.env,
          DEVD_SESSION_ID: session,
          DEVD_ROLE: "engineer",
          DEVD_CARD: card,
        },
        err: (t) => {
          errText += t;
        },
      });
      return { code, err: errText };
    },
    addCard: (card: string) => {
      putCard(card, "Todo", `Card ${card}`, CARD_TEXT);
      const r = Store.open(dbPath, clock);
      if (!r.ok) throw new Error(r.error.kind);
      specPass(r.value, card, CARD_TEXT, `Card ${card}`);
      r.value.saveCardText({
        card_id: LinearId.parse(card),
        connection: "c",
        title: `Card ${card}`,
        description: CARD_TEXT,
        saved_at: clock.now(),
      });
      r.value.close();
    },
  };
}

for (const pending of [false, true]) {
  test(
    pending
      ? "a pending message for the landed Engineer keeps it running and its slot held"
      : "a closeout posted through the command stops the landed Engineer and starts the ready card in one pass",
    async () => {
      const w = await world({ slots: 1, cards: 1 });
      await w.tick();
      expect(w.started).toEqual(["MOX-1"]);
      const [mou1] = w.store((s) =>
        s
          .listSessions()
          .filter((x) => x.role === "engineer" && x.card_id?.endsWith("MOX-1") === true),
      );
      if (mou1 === undefined) throw new Error("no session");
      const card = mou1.card_id;
      w.store((s) => s.appendEvent("card.landed", { card, connection: "c" }));
      const posted = await w.closeout("MOX-1", mou1.session_id);
      expect(posted.code, posted.err).toBe(0);
      expect(w.events("card.closeout-posted")).toHaveLength(1);
      if (pending)
        w.store((s) =>
          s.addMessage({
            kind: "session-tell",
            type: "message",
            from: "tl:p",
            to: mou1.name,
            text: "m",
          }),
        );
      w.addCard("MOX-2");
      await w.tick();
      const reasons = w.events("session.stop-reason").map((e) => e.reason);
      if (pending) {
        expect(reasons).toEqual([]);
        expect(w.stopped).toEqual([]);
        expect(w.started).toEqual(["MOX-1"]);
        return;
      }
      expect(reasons).toEqual(["card landed"]);
      expect(w.stopped).toEqual([mou1.session_id]);
      expect(w.started).toEqual(["MOX-1", "MOX-2"]);
    },
  );
}
