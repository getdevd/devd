/** The send sites of `devd review spec`: the cap notice, the cap ask and its repeats. */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeSpecReviewer } from "../fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../fake-tracker.ts";
import { seedSpecState } from "../spec-pass.ts";
import { checkoutDir, tempDir } from "../tmp.ts";
import type { Ran, Row, Site } from "./kit.ts";

const CRITERIA = "\n## Acceptance criteria\n\nC1 | kind: unit | assert: x\n";
const USAGE = { input_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 1 };
const FAIL = "VERDICT: FAIL\n- [high] claim X is wrong\n";
const OPEN = "VERDICT: FAIL\n- [open E1] claim X is wrong\n";
const TL = { DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: "s-tl" };

/** A home with a spec cap of 2 rounds, a scripted reviewer, and the real `devd` entry point. */
function rig() {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      connections: {},
      projects: { p: { repo: join(home, "project") } },
      spec: { rounds: 2 },
    }),
  );
  const dbPath = join(home, ".devd", "devd.db");
  const dir = checkoutDir();
  const replies: string[] = [];
  const reviewer = new FakeSpecReviewer(() =>
    ok({ message: replies.shift() ?? FAIL, usage: USAGE }),
  );
  const { factory } = fakeFactory({ one: new FakeTracker([{ id: "todo", name: "Todo" }]) });
  const cli = (argv: readonly string[], env: Record<string, string> = {}) => {
    const deps: CliDeps = {
      clock: new FakeClock(1_000),
      env: { HOME: home, ...env },
      cwd: dir,
      out: () => {},
      err: () => {},
      which: () => null,
      tracker: factory,
      reviewer: reviewer.factory(),
      verifyResults: storedVerifyResults,
      runner: () => {
        throw new Error("no session");
      },
      git: gitRunner,
      codeHost: () => {
        throw new Error("no ship");
      },
      readStdin: async () => "",
    };
    return main(argv, deps);
  };
  let n = 0;
  const spec = (card: string, env: Record<string, string> = {}) => {
    const path = join(dir, `d${++n}`);
    writeFileSync(path, `draft ${n}\n${CRITERIA}`);
    return cli(["review", "spec", path, "--card", card], env);
  };
  const opened = Store.open(dbPath, new FakeClock(1));
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const tl = () =>
    store.insertSession({
      session_id: "s-tl",
      name: "tl:p",
      role: "tl",
      card_id: null,
      project: "p",
      machine: "m",
      runtime: "claude",
      handle: "s-tl",
      cwd: "/w",
      status: "running",
      started_at: 1,
    });
  return { cli, spec, store, replies, tl };
}

const row = (kind: string, to: string, state: Row["state"] = "pending"): Row[] => [
  { kind, to, state },
];

/** Two failed rounds from a TL session: the cap notice goes to the TL. */
async function notice(): Promise<Ran> {
  const r = rig();
  r.tl();
  r.replies.push(FAIL, OPEN);
  await r.spec("A-1", TL);
  await r.spec("A-1", TL);
  // With an EM running, the notice of the next card goes to the EM.
  r.store.insertSession({
    session_id: "s-em",
    name: "em",
    role: "em",
    card_id: null,
    project: null,
    machine: "m",
    runtime: "claude",
    handle: "s-em",
    cwd: "/w",
    status: "running",
    started_at: 1,
  });
  r.replies.push(FAIL, OPEN);
  await r.spec("A-2", TL);
  await r.spec("A-2", TL);
  return { store: r.store, after: 0 };
}

/** Two failed rounds from outside a session: the cap question goes to the EM. */
async function ask(): Promise<Ran> {
  const r = rig();
  r.replies.push(FAIL, OPEN);
  await r.spec("A-1");
  await r.spec("A-1");
  return { store: r.store, after: 0 };
}

export const SPEC_SITES: Site[] = [
  {
    id: "cli/review-spec.ts:storeNotice:spec-cap-notice-em,spec-cap-notice-lead",
    rows: [
      { kind: "spec-cap-notice-lead", to: "tl:p", state: "pending" },
      { kind: "spec-cap-notice-em", to: "em", state: "pending" },
    ],
    run: notice,
  },
  {
    id: "cli/review-spec.ts:afterFailedRound:spec-cap-ask",
    rows: row("spec-cap-ask", "em"),
    run: ask,
  },
  {
    id: "cli/review-spec.ts:askAgain:spec-cap-ask",
    rows: row("spec-cap-ask", "em"),
    run: async () => {
      const r = rig();
      r.replies.push(FAIL, OPEN);
      await r.spec("A-1");
      await r.spec("A-1");
      const first = Number(r.store.eventsOfKind("spec.cap-asked").at(-1)?.data.message);
      r.store.answerMessage(first, "tl:devd", "go on");
      const after = r.store.maxMessageId();
      await r.spec("A-1");
      return { store: r.store, after };
    },
  },
  {
    id: "cli/review-spec.ts:specDecideCommand:spec-cap-ask",
    rows: row("spec-cap-ask", "em"),
    run: async () => {
      const r = rig();
      r.tl();
      r.replies.push(FAIL, OPEN);
      await r.spec("A-1", TL);
      await r.spec("A-1", TL);
      const after = r.store.maxMessageId();
      const code = await r.cli(
        ["review", "spec-decide", "A-1", "--choice", "owner", "--reason", "too big"],
        TL,
      );
      if (code !== 0) throw new Error(`spec-decide exited ${code}`);
      return { store: r.store, after };
    },
  },
  {
    id: "cli/review-spec.ts:askForSeries:spec-cap-ask",
    rows: row("spec-cap-ask", "em"),
    run: async () => {
      const r = rig();
      for (let round = 1; round <= 4; round++) {
        r.store.addSpecReview({
          card_id: "A-1",
          round,
          verdict: "FAIL",
          reply: FAIL,
          draft_sha256: `sha${round}`,
          draft: `draft ${round}`,
        });
        seedSpecState(r.store, "A-1", "FAIL", `draft ${round}`);
      }
      const message = r.store.addMessage({
        kind: "spec-cap-notice-lead",
        type: "message",
        from: "devd",
        to: "tl:p",
        text: "cap",
      });
      r.store.appendEvent("spec.cap-noticed", { card: "A-1", message, to: "tl:p", after_round: 2 });
      r.store.appendEvent("spec.decision", {
        card: "A-1",
        notice: message,
        choice: "scope",
        reason: "r",
        finding: null,
        by: "owner",
      });
      const after = r.store.maxMessageId();
      await r.spec("A-1");
      return { store: r.store, after };
    },
  },
];
