import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeReviewer } from "../../helpers/fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { fakeProbe, TEST_VERSION } from "../../helpers/preflight.ts";
import { seedSpecState } from "../../helpers/spec-pass.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { checkoutDir, tempDir } from "../../helpers/tmp.ts";

const A = "aaaaaaaa-1111-4111-8111-111111111111";
const B = "bbbbbbbb-1111-4111-8111-111111111111";
const SECRET_A = "secret-of-a";
const SECRET_B = "secret-of-b";
const USAGE = { input_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 1 };

type Run = { readonly code: number; readonly out: string; readonly err: string };
type Role = "tl" | "engineer";

/** A home with a store that holds two live sessions, A and B, each with its own secret. */
function rig(role: Role = "tl") {
  const home = tempDir("devd-caller-secret-");
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "claude-opus-5-5",
      connections: {
        one: {
          kind: "linear",
          workspace: "w",
          team: "A",
          api_key_env: "DEVD_TEST_KEY",
          states: { ready: "Queued", in_progress: "Doing", in_review: "Checking", done: "Done" },
        },
      },
      projects: {
        p: { repo: "/o/one", connection: "one" },
        q: { repo: "/o/two", connection: "one" },
      },
    }),
  );
  const tracker = new FakeTracker([{ id: "doing", name: "Doing" }]);
  tracker.put("A-1", "Doing", "one", "", { rank: 1 });
  const runner = new StubRunner();
  for (const id of [A, B]) runner.status_.set(id, "running");
  const work = checkoutDir("devd-caller-secret-work-");
  const path = join(home, ".devd", "devd.db");
  // A finding must quote the draft: the quoted text is the first line of the draft in the prompt.
  const reviewer = new FakeReviewer((prompt) =>
    ok({
      message: `VERDICT: FAIL\n- [high] one \`${/\n```\n([^\n]*)\n/.exec(prompt)?.[1] ?? ""}\`\n`,
      usage: USAGE,
    }),
  );
  let drafts = 0;
  const store = <T>(f: (s: Store) => T): T => {
    const opened = Store.open(path, new FakeClock(1_000));
    if (!opened.ok) throw new Error(opened.error.kind);
    try {
      return f(opened.value);
    } finally {
      opened.value.close();
    }
  };
  const sessions: [string, string, string, string][] = [
    [A, "p", SECRET_A, "A-1"],
    [B, "q", SECRET_B, "B-1"],
  ];
  for (const [id, project, secret, card] of sessions) {
    store((s) =>
      s.insertSession({
        session_id: id,
        name: role === "tl" ? `tl:${project}` : `eng:${card}`,
        role,
        card_id: role === "tl" ? null : card,
        project: role === "tl" ? project : null,
        machine: "hq",
        runtime: "fake",
        handle: id,
        cwd: "/w",
        status: "running",
        started_at: 1,
        secret_hash: hashSessionSecret(secret),
      }),
    );
  }
  const cli = async (argv: readonly string[], env: Record<string, string>, stdin = "{}") => {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock: new FakeClock(1_000),
      env: { HOME: home, DEVD_TEST_KEY: "k", ...env },
      cwd: work,
      out: (t) => {
        out += t;
      },
      err: (t) => {
        err += t;
      },
      which: () => null,
      probe: fakeProbe(),
      version: TEST_VERSION,
      tracker: fakeFactory({ one: tracker }).factory,
      verifyCard: async () => ({
        result: null,
        error: { kind: "tests-failed", detail: "1 failed", output: "" },
      }),
      reviewer: reviewer.factory(),
      verifyResults: storedVerifyResults,
      runner: () => runner,
      git: gitRunner,
      codeHost: () => {
        throw new Error("no ship");
      },
      readStdin: async () => stdin,
    };
    const code = await main(argv, deps);
    return { code, out, err } satisfies Run;
  };
  /** Every row of every table, to see whether a call wrote. */
  const dump = (): string => {
    const db = new Database(path, { readonly: true });
    try {
      const names = z
        .array(z.strictObject({ name: z.string() }))
        .parse(db.query("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all());
      return JSON.stringify(names.map((t) => db.query(`SELECT * FROM ${t.name}`).all()));
    } finally {
      db.close();
    }
  };
  /** A new draft file for `review spec`. */
  const draft = (): string => {
    const file = join(home, `draft-${++drafts}.md`);
    writeFileSync(
      file,
      `draft ${drafts}\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: x\n`,
    );
    return file;
  };
  return { home, cli, dump, store, draft, runner, tracker };
}
type Rig = ReturnType<typeof rig>;

const failRow = (card: string, round: number): Parameters<Store["addSpecReview"]>[0] => ({
  card_id: card,
  round,
  verdict: "FAIL",
  reply: "VERDICT: FAIL\n- [high] earlier\n",
  draft_sha256: "0".repeat(64),
  draft: `setup draft ${round}\n`,
});

/** One production call site of `callerOf`, and a command that reaches it. */
type Site = {
  readonly file: string;
  readonly fn: string;
  readonly role?: Role;
  readonly handoff?: boolean;
  /** Puts the store in the state the command needs. */
  readonly setup?: (r: Rig) => void | Promise<void>;
  readonly argv: (r: Rig) => readonly string[];
  readonly env?: Record<string, string>;
  /** True when the run shows the call was taken as session B. */
  readonly accepted: (r: Rig, run: Run) => boolean;
  /**
   * `exit`: a refused call exits non-zero and writes nothing. `quiet`: a hook or the HQ verb
   * answers without a non-zero exit, and writes nothing. `owner`: the call goes on as the owner.
   */
  readonly refusal: "exit" | "quiet" | "owner";
  /** For `owner`: true when the run went on as the owner; the default reads `card.unblocked`. */
  readonly asOwner?: (r: Rig) => boolean;
};

/** One message for each of the two sessions, so a run shows whose inbox it read. */
const seedInboxes = (r: Rig, role: Role) =>
  r.store((s) => {
    const to = (card: string, project: string) => (role === "tl" ? `tl:${project}` : `eng:${card}`);
    s.addMessage({
      kind: "owner-line",
      type: "message",
      from: "owner",
      to: to("A-1", "p"),
      text: "for-a",
    });
    s.addMessage({
      kind: "owner-line",
      type: "message",
      from: "owner",
      to: to("A-1", "p"),
      text: "for-a too",
    });
    s.addMessage({
      kind: "owner-line",
      type: "message",
      from: "owner",
      to: to("B-1", "q"),
      text: "for-b",
    });
  });
/** True when the run shows B's inbox and not A's. */
const showsBOnly = (run: Run) => run.out.includes("for-b") && !run.out.includes("for-a");
/** The messages B sent, by text. */
const ownerUnblocked = (r: Rig) =>
  r.store((s) => s.eventsOfKind("card.unblocked").some((e) => e.data.by === "owner"));
const capNoticed = (r: Rig) =>
  r.store((s) =>
    s.eventsOfKind("spec.cap-noticed").some((e) => messageFrom(s, e.data.message) === B),
  );
const capAsked = (r: Rig, count: number) =>
  r.store(
    (s) =>
      s.eventsOfKind("spec.cap-asked").filter((e) => messageFrom(s, e.data.message) === B)
        .length === count,
  );
const messageFrom = (s: Store, id: unknown) =>
  typeof id === "number" ? s.getMessage(id)?.from_addr : undefined;

const SITES: readonly Site[] = [
  {
    file: "src/cli/session-project.ts",
    fn: "handoffRefusal",
    handoff: true,
    setup: (r) => {
      const file = join(r.home, ".devd", "config.json");
      const raw = z
        .object({
          projects: z.record(z.string(), z.object({ repo: z.string(), connection: z.string() })),
        })
        .passthrough()
        .parse(JSON.parse(readFileSync(file, "utf8")));
      writeFileSync(
        file,
        JSON.stringify({
          ...raw,
          projects: { ...raw.projects, q: { ...raw.projects.q, tracker_project: "proj-q" } },
        }),
      );
      r.tracker.put("B-1", "Doing", "one", "", { projectId: "proj-q" });
    },
    argv: () => ["card", "priority", "B-1", "high", "--project", "q"],
    accepted: (r) => r.tracker.priorities.get("B-1") === "high",
    refusal: "exit",
  },
  {
    file: "src/cli/card.ts",
    fn: "commentSenderRefusal",
    role: "engineer",
    setup: (r) => {
      // HQ posts an Engineer's forwarded comment with the key from its key file.
      const config = join(r.home, ".devd", "config.json");
      const keyFile = join(r.home, "linear.key");
      writeFileSync(keyFile, "k\n");
      const raw = z.record(z.string(), z.unknown()).parse(JSON.parse(readFileSync(config, "utf8")));
      writeFileSync(config, JSON.stringify({ ...raw, linear: { key_file: keyFile } }));
      r.tracker.put("B-1", "Doing", "one", "", { rank: 2 });
    },
    argv: () => ["card", "comment", "B-1", "timing note", "--forwarded", "--project", "q"],
    accepted: (r) => r.tracker.comments.some((c) => c.id === "B-1"),
    refusal: "exit",
  },
  {
    file: "src/cli/review-spec.ts",
    fn: "specLeadProject",
    setup: (r) => {
      const file = join(r.home, ".devd", "config.json");
      const raw = z
        .object({
          projects: z.record(z.string(), z.object({ repo: z.string(), connection: z.string() })),
        })
        .passthrough()
        .parse(JSON.parse(readFileSync(file, "utf8")));
      writeFileSync(
        file,
        JSON.stringify({
          ...raw,
          claude_model: "policy-model",
          model_registry: [
            { alias: "policy-model", provider: "anthropic", model: "claude-sonnet-5-5" },
          ],
          projects: {
            ...raw.projects,
            q: {
              ...raw.projects.q,
              tracker_project: "proj-q",
              lead_policy: {
                engineer: "policy-model",
                verifier: "policy-model",
                reviewers: { default: ["policy-model"] },
              },
            },
          },
        }),
      );
      r.tracker.put("B-1", "Doing", "one", "", { projectId: "proj-q" });
    },
    argv: (r) => ["review", "spec", r.draft(), "--card", "B-1", "--project", "q"],
    accepted: (r) =>
      r.store(
        (s) =>
          s.leadPolicySnapshot("q", "B-1")?.policy != null &&
          s.specReviewsForCard("B-1").length === 1,
      ),
    refusal: "exit",
  },
  {
    // A TL answers a blocked Engineer: the resume names who cleared the block. A refused
    // caller does not stop the resume; the block is then cleared by `owner`.
    file: "src/sessions/lifecycle.ts",
    fn: "resumedBy",
    setup: (r) =>
      r.store((s) => {
        s.insertSession({
          session_id: "cccccccc-1111-4111-8111-111111111111",
          name: "eng:A-1",
          role: "engineer",
          card_id: "A-1",
          project: "p",
          machine: "hq",
          runtime: "fake",
          handle: "c",
          cwd: ".",
          status: "running",
          started_at: 1,
        });
        seedSpecState(s, "A-1", "PASS", "", "one");
        s.appendEvent("card.blocked", {
          card: "A-1",
          session: "cccccccc-1111-4111-8111-111111111111",
          reason: "need a key",
        });
        s.recordSessionExit("cccccccc-1111-4111-8111-111111111111", "blocked");
      }),
    argv: () => ["resume", "eng:A-1", "--message", "use the key"],
    accepted: (r) =>
      r.store((s) => s.eventsOfKind("card.unblocked").some((e) => e.data.by === "tl:q")),
    refusal: "owner",
  },
  {
    // A TL stops an Engineer: the exit event names the TL. A refused caller does not stop
    // the stop; the event then holds the plain reason.
    file: "src/cli/sessions.ts",
    fn: "stopCommand",
    setup: (r) => {
      const id = "cccccccc-1111-4111-8111-111111111111";
      r.runner.status_.set(id, "running");
      r.store((s) =>
        s.insertSession({
          session_id: id,
          name: "eng:A-1",
          role: "engineer",
          card_id: "A-1",
          project: "p",
          machine: "hq",
          runtime: "fake",
          handle: "c",
          cwd: ".",
          status: "running",
          started_at: 1,
        }),
      );
    },
    argv: () => ["stop", "eng:A-1", "--reason", "fixture stop"],
    accepted: (r) =>
      r.store((s) => s.eventsOfKind("session.exit").some((e) => e.data.reason === "tl:q")),
    asOwner: (r) =>
      r.store((s) => s.eventsOfKind("session.exit").some((e) => e.data.reason === "stop")),
    refusal: "owner",
  },
  {
    // A stated wait lands on the row of the session whose secret was given, not on A's.
    file: "src/cli/waiting.ts",
    fn: "waitingLocal",
    role: "engineer",
    argv: () => ["waiting", "host load", "--until", "need:1"],
    accepted: (r) =>
      r.store(
        (s) => s.getSession(B)?.wait_reason === "host load" && s.getSession(A)?.wait_reason == null,
      ),
    refusal: "exit",
  },
  {
    file: "src/cli/messages.ts",
    fn: "withCaller",
    setup: (r) => seedInboxes(r, "tl"),
    argv: () => ["inbox"],
    accepted: (_r, run) => run.code === 0 && showsBOnly(run),
    refusal: "exit",
  },
  {
    file: "src/cli/messages.ts",
    fn: "inboxWait",
    setup: (r) => seedInboxes(r, "tl"),
    argv: () => ["inbox", "--wait"],
    // The wait lists the pending messages of the caller: B's, not A's.
    accepted: (_r, run) => run.code === 0 && showsBOnly(run),
    refusal: "exit",
  },
  {
    file: "src/cli/hq-store.ts",
    fn: "authorized",
    argv: () => ["hq-store", "ping", "{}"],
    accepted: (_r, run) => run.out.includes(`"session_id":"${B}"`),
    refusal: "quiet",
  },
  {
    file: "src/cli/hook-messages.ts",
    fn: "promptHook",
    role: "engineer",
    setup: (r) => {
      seedInboxes(r, "engineer");
      r.store((s) => s.setIdleSince(B, 1));
    },
    argv: () => ["hook", "UserPromptSubmit"],
    accepted: (r) => r.store((s) => s.getSession(B)?.idle_since === null),
    refusal: "quiet",
  },
  {
    file: "src/cli/hook-messages.ts",
    fn: "openSession",
    role: "engineer",
    setup: (r) => seedInboxes(r, "engineer"),
    argv: () => ["hook", "Stop"],
    accepted: (r) => r.store((s) => s.getSession(B)?.idle_since === 1_000),
    refusal: "quiet",
  },
  {
    file: "src/cli/hook-messages.ts",
    fn: "setState",
    role: "engineer",
    setup: (r) => seedInboxes(r, "engineer"),
    argv: () => ["hook", "Stop"],
    env: { DEVD_HQ_STATE: "idle" },
    accepted: (r) => r.store((s) => s.getSession(B)?.idle_since === 1_000),
    refusal: "quiet",
  },
  {
    file: "src/cli/hook-messages.ts",
    fn: "answerWorker",
    role: "engineer",
    setup: (r) => seedInboxes(r, "engineer"),
    argv: () => ["hook", "UserPromptSubmit"],
    env: { DEVD_HQ_STATE: "prompt" },
    accepted: (_r, run) => showsBOnly(run),
    refusal: "quiet",
  },
  {
    file: "src/cli/config.ts",
    fn: "configSetLocked",
    argv: () => ["config", "set", "tick.interval_seconds", "30"],
    // The change is told to the owner, from the session that made it.
    accepted: (r, run) =>
      run.code === 0 &&
      r.store((s) =>
        s
          .messagesOf(["em"])
          .some((m) => m.from_addr === B && m.text.includes("tick.interval_seconds")),
      ),
    refusal: "exit",
  },
  {
    file: "src/cli/project-repo.ts",
    fn: "writeRefusal",
    argv: (r) => {
      const path = join(r.home, "checkout");
      mkdirSync(join(path, ".git"), { recursive: true });
      return ["project", "repo", "add", "p", "k", path];
    },
    // The audit event names the session that made the change.
    accepted: (r, run) =>
      run.code === 0 &&
      r.store((s) => s.eventsOfKind("config.repo-added").some((e) => e.data.session === B)),
    refusal: "exit",
  },
  {
    // The audit comment names the role of B's row (`tl`): A is the EM and the owner is the lead.
    file: "src/cli/verify.ts",
    fn: "resetRole",
    setup: async (r) => {
      // A is the EM, B a TL: the role in the audit comment tells them apart.
      const db = new Database(join(r.home, ".devd", "devd.db"), { strict: true });
      db.run("UPDATE sessions SET role = 'em', name = 'em', project = NULL WHERE session_id = ?", [
        A,
      ]);
      db.close();
      // The audit comment goes to the tracker of the project of the card's Engineer.
      r.store((st) =>
        st.insertSession({
          session_id: "cccccccc-1111-4111-8111-111111111111",
          name: "eng:A-1",
          role: "engineer",
          card_id: "A-1",
          project: "p",
          machine: "hq",
          runtime: "fake",
          handle: "c",
          cwd: "/w",
          status: "running",
          started_at: 1,
        }),
      );
      const check = join(r.home, "check.json");
      writeFileSync(check, JSON.stringify({ no_behaviour: "a docs change" }));
      for (let i = 0; i < 10; i++) await r.cli(["verify", "--card", "A-1", "--check", check], {});
    },
    argv: () => ["verify", "--reset", "A-1"],
    accepted: (r, run) =>
      run.code === 0 &&
      r.tracker.comments.length === 1 &&
      (r.tracker.comments[0]?.body ?? "").includes("by the tl role"),
    refusal: "exit",
  },
  {
    file: "src/cli/review-spec.ts",
    fn: "deciderOf",
    setup: (r) =>
      r.store((s) => {
        for (const n of [1, 2]) s.addSpecReview(failRow("A-1", n));
        const notice = s.addMessage({
          kind: "owner-line",
          type: "message",
          from: "owner",
          to: "tl:q",
          text: "cap",
        });
        s.appendEvent("spec.cap-noticed", {
          card: "A-1",
          message: notice,
          to: "tl:q",
          after_round: 2,
        });
      }),
    argv: () => ["review", "spec-decide", "A-1", "--choice", "owner", "--reason", "r"],
    // The decision is recorded as made by B.
    accepted: (r) => r.store((s) => s.eventsOfKind("spec.decision").some((e) => e.data.by === B)),
    refusal: "exit",
  },
  {
    // The third failed review of a fresh card reaches the cap: noticeTarget and storeNotice.
    file: "src/cli/review-spec.ts",
    fn: "noticeTarget",
    setup: (r) =>
      r.store((s) => {
        for (const round of [1, 2]) s.addSpecReview(failRow("A-1", round));
      }),
    argv: (r) => ["review", "spec", r.draft(), "--card", "A-1"],
    accepted: (r) => capNoticed(r),
    refusal: "exit",
  },
  {
    file: "src/cli/review-spec.ts",
    fn: "storeNotice",
    setup: (r) =>
      r.store((s) => {
        for (const round of [1, 2]) s.addSpecReview(failRow("A-1", round));
      }),
    argv: (r) => ["review", "spec", r.draft(), "--card", "A-1"],
    accepted: (r) => capNoticed(r),
    refusal: "exit",
  },
  {
    // After a reset, the third failed review of the series stores the cap's ask.
    file: "src/cli/review-spec.ts",
    fn: "afterFailedRound",
    setup: (r) =>
      r.store((s) => {
        for (const n of [1, 2, 3, 4]) s.addSpecReview(failRow("A-1", n));
        s.appendEvent("spec.series-reset", { card: "A-1", answer: 1, after_round: 2 });
      }),
    argv: (r) => ["review", "spec", r.draft(), "--card", "A-1"],
    accepted: (r) => capAsked(r, 1),
    refusal: "exit",
  },
  {
    // A capped series after a reset with no ask yet.
    file: "src/cli/review-spec.ts",
    fn: "askForSeries",
    setup: (r) =>
      r.store((s) => {
        for (const n of [1, 2, 3, 4]) s.addSpecReview(failRow("A-1", n));
        s.appendEvent("spec.series-reset", { card: "A-1", answer: 1, after_round: 2 });
      }),
    argv: (r) => ["review", "spec", r.draft(), "--card", "A-1"],
    accepted: (r) => capAsked(r, 1),
    refusal: "exit",
  },
  {
    // An ask that someone other than the EM answered is asked again, from B.
    file: "src/cli/review-spec.ts",
    fn: "askAgain",
    setup: (r) =>
      r.store((s) => {
        for (const n of [1, 2, 3, 4]) s.addSpecReview(failRow("A-1", n));
        s.appendEvent("spec.series-reset", { card: "A-1", answer: 1, after_round: 2 });
        const ask = s.addMessage({
          kind: "session-ask",
          type: "ask",
          from: "owner",
          to: "em",
          text: "cap?",
        });
        s.appendEvent("spec.cap-asked", { card: "A-1", message: ask, after_round: 2 });
        s.answerMessage(ask, A, "go");
      }),
    argv: (r) => ["review", "spec", r.draft(), "--card", "A-1"],
    accepted: (r) => capAsked(r, 1),
    refusal: "exit",
  },
];

/**
 * The module specifier of messages/address, from any file: `../messages/address.ts`,
 * `./address.ts`, with or without the extension.
 */
const ADDRESS_SPECIFIER = "[\"'`][^\"'`]*(?:\\.|\\/)address(?:\\.ts)?[\"'`]";
const STATIC_IMPORT = new RegExp(`import\\b[^;]*?\\bfrom\\s*${ADDRESS_SPECIFIER}\\s*;?`, "gs");
const UNFOLLOWED = "an import form the scan cannot follow";

/**
 * Every call of `callerOf` imported from messages/address in the text of one file: the import
 * (renamed, or through a namespace) is resolved first, then each call of it, and the top-level
 * function around it names the site. A use of the name that is not a call, and any other way to
 * reach the module (dynamic import, `require`, a re-export), is reported as a site no table row
 * can match, so it fails the coverage test. The local `callerOf` of pmv.ts is not imported.
 */
function sitesIn(file: string, text: string): { file: string; fn: string }[] {
  const out: { file: string; fn: string }[] = [];
  const names = callerNames(text);
  const body = text.replace(STATIC_IMPORT, "");
  if (new RegExp(ADDRESS_SPECIFIER).test(body)) out.push({ file, fn: UNFOLLOWED });
  if (names.length === 0) return out;
  const alternatives = names.map((n) => n.replace(".", "\\.")).join("|");
  const calls = new RegExp(`(?<![\\w.])(?:${alternatives})\\s*\\(`, "g");
  const lines = body.split("\n");
  lines.forEach((line, i) => {
    for (const _ of line.matchAll(calls)) out.push({ file, fn: enclosingFunction(lines, i) });
  });
  const uses = new RegExp(`(?<![\\w.])(?:${alternatives})(?!\\s*\\()(?![\\w])`, "g");
  for (const _ of body.matchAll(uses)) out.push({ file, fn: "a use that is not a call" });
  return out;
}

function callSites(): { file: string; fn: string }[] {
  const files = [...new Bun.Glob("src/**/*.ts").scanSync(process.cwd())];
  return files.flatMap((file) => sitesIn(file, readFileSync(join(process.cwd(), file), "utf8")));
}

/** The names `callerOf` goes by in a file: as imported, renamed, or through a namespace. */
function callerNames(text: string): string[] {
  const names: string[] = [];
  const from = `\\s*from\\s*${ADDRESS_SPECIFIER}`;
  for (const m of text.matchAll(new RegExp(`import\\s*(?:type\\s*)?\\{([^}]*)\\}${from}`, "g"))) {
    for (const part of (m[1] ?? "").split(",")) {
      const [orig, alias] = part.trim().split(/\s+as\s+/);
      if (orig === "callerOf") names.push(alias ?? orig);
    }
  }
  for (const m of text.matchAll(new RegExp(`import\\s*\\*\\s*as\\s+(\\w+)${from}`, "g")))
    names.push(`${m[1]}.callerOf`);
  return names;
}

/** The name of the top-level function or constant whose body holds line `at`. */
function enclosingFunction(lines: readonly string[], at: number): string {
  const head = /^(?:export\s+)?(?:async\s+)?function\s+(\w+)|^(?:export\s+)?const\s+(\w+)\s*=/;
  for (let i = at; i >= 0; i--) {
    const m = head.exec(lines[i] ?? "");
    if (m !== null) return m[1] ?? m[2] ?? "?";
  }
  return "?";
}

describe("the scan for the call sites of callerOf", () => {
  const fns = (text: string) => sitesIn("src/x.ts", text).map((x) => x.fn);
  const wrap = (imp: string, call: string) => `${imp}\nexport function site() {\n  ${call}\n}\n`;

  test("it finds a plain, a renamed, a spaced and a namespace call", () => {
    const named = '"../messages/address.ts"';
    expect(fns(wrap(`import { callerOf } from ${named};`, "callerOf(env, store);"))).toEqual([
      "site",
    ]);
    expect(fns(wrap(`import { callerOf as who } from ${named};`, "who (env, store);"))).toEqual([
      "site",
    ]);
    expect(fns(wrap(`import * as a from ${named};`, "a.callerOf(env, store);"))).toEqual(["site"]);
    expect(fns(wrap('import { callerOf } from "./address";', "callerOf(env, store);"))).toEqual([
      "site",
    ]);
  });

  test("it follows single-quoted and backtick specifiers", () => {
    const single = "import { callerOf } from '../messages/address.ts';";
    expect(fns(wrap(single, "callerOf(env, store);"))).toEqual(["site"]);
    expect(fns("const m = await import('../messages/address.ts');")).toContain(UNFOLLOWED);
    expect(fns("const m = require(`../messages/address`);")).toContain(UNFOLLOWED);
  });

  test("it finds a call in a multi-line import and after a type import", () => {
    const imp =
      'import type { Caller } from "../messages/address.ts";\nimport {\n  callerOf,\n  parentOf,\n} from "../messages/address.ts";';
    expect(fns(wrap(imp, "callerOf(env, store);"))).toEqual(["site"]);
  });

  test("it reports a use of the name that is not a call", () => {
    const imp = 'import { callerOf } from "../messages/address.ts";';
    expect(fns(wrap(imp, "const f = callerOf;"))).toEqual(["a use that is not a call"]);
  });

  const forms: [string, string][] = [
    [
      "a dynamic import",
      'const m = await import("../messages/address.ts"); m.callerOf(env, store);',
    ],
    ["a require", 'const m = require("../messages/address"); m.callerOf(env, store);'],
    ["a re-export", 'export { callerOf } from "../messages/address.ts";'],
    ["a star re-export", 'export * from "./address.ts";'],
  ];
  for (const [label, text] of forms) {
    test(`it reports ${label}`, () => {
      expect(fns(text)).toContain(UNFOLLOWED);
    });
  }

  test("it ignores a file that never names the module", () => {
    expect(fns(wrap('import { z } from "zod";', "const callerOf = () => 1; callerOf();"))).toEqual(
      [],
    );
  });
});

const ENV_OF = (id: string, secret: string | undefined, extra: Record<string, string> = {}) => ({
  DEVD_SESSION_ID: id,
  DEVD_ROLE: extra.DEVD_ROLE ?? "tl",
  ...(secret === undefined ? {} : { DEVD_SESSION_SECRET: secret }),
  ...extra,
});

describe("the call sites of callerOf", () => {
  for (const argv of [
    ["run", "A-1", "--project", "p"],
    ["tick", "--local-verifier", "A-1", "--project", "p"],
  ]) {
    test(`${argv[0]} refuses worker credentials without changing the store`, async () => {
      const r = rig("engineer");
      const before = r.dump();
      for (const secret of [SECRET_B, SECRET_A, undefined, "made-up"]) {
        const run = await r.cli(argv, ENV_OF(B, secret, { DEVD_ROLE: "engineer" }));
        expect(run.code).not.toBe(0);
        expect(run.err).toContain("local operator");
        expect(r.dump()).toEqual(before);
      }
    });
  }

  test("the table names every production call site, by file and function", () => {
    const found = callSites().map((c) => `${c.file} ${c.fn}`);
    // This site authenticates disclosure only, not blocker admission. Its valid and invalid
    // credential behavior is exercised through the actual router in cli/stuck.test.ts.
    const disclosureOnly = [
      "src/cli/done.ts blockCard",
      // Exact worker attempt admission and retry are exercised through the router in cli/stuck.test.ts.
      "src/cli/codex-publish.ts dispatchCodexHandoff",
      "src/cli/done.ts finishCodexBlock",
      // The second check reauthenticates after the asynchronous worker preflight.
      "src/cli/done.ts finishCodexBlock",
      "src/cli/done.ts finishCodexDone",
      // Explicit override authentication is exercised in cli/resume-clear-inbox.test.ts.
      "src/cli/admission-decision.ts decisionOf",
      // Done decisions authenticate the actor; real command cases are in cli/card.test.ts.
      "src/cli/card.ts executeMove",
      // A verifier row with the right secret reads the key from poll.env; other callers are
      // refused: both are run through the router in trackers/verifier-key.test.ts.
      "src/cli/session-project.ts isVerifierCaller",
      // The real resume entry point tests valid and invalid credentials for continuation metadata.
      "src/sessions/lifecycle.ts verifiedInstruction",
      // A spawn's --tool and --model: no, wrong and ended-session secrets are refused and the
      // live TL and EM accepted through the real router in sessions/spawn-launch-choice.test.ts.
      "src/cli/spawn.ts choiceRefusal",
      // Verifier admission is exercised through the real spawn in sessions/spawn-verifier.test.ts.
      "src/cli/spawn.ts verifierCallerRefusal",
      // A forwarded proof read: no session and a wrong secret are refused and a live session
      // of another card accepted through the real router in cli/pmv-proof-send.test.ts.
      // `owner-need add` and `met` read only the kind of the caller: callerOf refuses a wrong
      // or missing secret before either acts, and a session may not meet a need.
      // `devd operator on|off` is for the owner alone: callerOf refuses a wrong or missing
      // secret first, and any session caller is refused in operator/rights.test.ts.
      "src/cli/operator.ts operatorCommand",
      "src/cli/owner-need.ts addNeed",
      "src/cli/owner-need.ts closeNeed",
      "src/cli/owner-need.ts metNeed",
      // `devd gap` reads the caller through `withCaller`: callerOf refuses a wrong or missing
      // secret first, and a session below the EM is refused by role in cli/gap.test.ts.
      "src/cli/gap.ts withCaller",
      // The gate of a call over a worker key: right and wrong secrets, keys and roles are
      // checked through the real router in cli/worker-key-gate.test.ts.
      "src/cli/worker-key-gate.ts callRefusal",
      // Who may answer a card text proposal: the Engineer, another Engineer, a TL of another
      // project, the TL and the owner are tried through the real router in cli/card-proposal.test.ts.
      "src/cli/card-proposal.ts answerRefusal",
      // Who may report a verdict: a call with no session, an Engineer and a stale verifier are
      // refused through the real router in unit/cli/pmv-report.test.ts.
      "src/cli/pmv.ts sessionRefusal",
      // The public spec review route tests authorized and invalid identities in
      // integration/cli/review-spec-evidence.test.ts.
      "src/cli/review-spec-evidence.ts evidenceProjectForCaller",
      "src/cli/ledger-of.ts localReviewers",
      // Current tracker membership reads authenticate the caller in both normal commands.
      // The tracked evidence case in integration/sessions/resume-authority.test.ts verifies it.
      "src/cli/sessions.ts refreshTrackedEvidenceText",
      "src/cli/spawn.ts refuseRead",
      "src/cli/spawn.ts startedBy",
      // The resume and start events only name the caller; an unproven caller is named `owner`.
      "src/sessions/lifecycle.ts resumeActor",
      // Both worker entry points authenticate before a privileged policy lookup. Their
      // matching-row worker route is exercised in integration/sessions/resume-authority.test.ts.
      "src/cli/hq-call.ts workerLegacyAdmission",
      // The owner-only commands refuse even an authenticated worker, as tested above.
      "src/cli/run-card.ts runCardCommand",
      "src/cli/tick.ts tickCommand",
      // The staging replay exercises wrong-role attempts and executor receipts through the router.
      "src/cli/staging.ts currentVerifier",
      "src/cli/staging.ts receipt",
      // The symptom replace is tried through the real entry in tick/symptom-replace.test.ts.
      "src/cli/symptom.ts replace",
      // A session named retro:* is refused every command but three, and a wrong secret is not a
      // retro session: both are tried through the real router in cli/gap-merge.test.ts.
      "src/cli/retro-gate.ts retroRefusal",
      // `devd retro finding add` reads the caller through callerOf: a wrong or missing secret is
      // refused first, and a session not named retro:* is refused in cli/retro-finding.test.ts.
      "src/cli/retro.ts finding",
      // `devd retro propose` reads the caller the same way and refuses any session that is not a
      // solver of the retro; it is tried in cli/retro-propose.test.ts.
      "src/cli/retro.ts propose",
      // `devd spawn retro` is owner-only and refuses any session caller, as the other roles do.
      "src/cli/spawn.ts callerDecision",
      // A blocker command refuses an unproven caller first; its rights are tried in
      // unit/cli/blocker-commands.test.ts.
      "src/cli/blocker.ts answer",
      "src/cli/blocker.ts hand",
      "src/cli/blocker.ts handOver",
      // `devd red-main repair` takes the owner or the chief of staff only; an Engineer, a verifier
      // and a tech lead are refused in cli/red-main-repair-command.test.ts.
      "src/cli/red-main.ts callerRole",
    ];
    const listed = [...SITES.map((s) => `${s.file} ${s.fn}`), ...disclosureOnly];
    expect(found.sort()).toEqual(listed.sort());
  });

  for (const site of SITES) {
    describe(`${site.file} ${site.fn}`, () => {
      const prepare = async (extra?: Record<string, string>) => {
        const r = rig(site.role ?? "tl");
        await site.setup?.(r);
        return { r, env: { DEVD_ROLE: site.role ?? "tl", ...site.env, ...extra } };
      };
      const attempt = async (r: Rig, env: Record<string, string>) => {
        const before = r.dump();
        const { DEVD_SESSION_ID, ...rest } = env;
        const actual =
          site.handoff === true && DEVD_SESSION_ID !== undefined
            ? { ...rest, DEVD_HANDOFF_SESSION_ID: DEVD_SESSION_ID }
            : env;
        const run = await r.cli(site.argv(r), actual);
        return { run, wrote: r.dump() !== before };
      };
      const expectHookRowUnchanged = (r: Rig, before: ReturnType<Store["getSession"]>) => {
        if (site.file === "src/cli/hook-messages.ts")
          expect(r.store((s) => s.getSession(B))).toEqual(before);
      };

      test("the right id and secret is accepted as that session", async () => {
        const { r, env } = await prepare();
        const { run } = await attempt(r, ENV_OF(B, SECRET_B, env));

        expect(site.accepted(r, run)).toBe(true);
      });

      const refused: [string, string | undefined][] = [
        ["session A's secret", SECRET_A],
        ["no secret", undefined],
        ["a made-up secret", "made-up"],
      ];
      for (const [label, secret] of refused) {
        test(`B's id with ${label} is refused and writes nothing`, async () => {
          const { r, env } = await prepare();
          const before = r.store((s) => s.getSession(B));
          const { run, wrote } = await attempt(r, ENV_OF(B, secret, env));
          expect(site.accepted(r, run)).toBe(false);
          expectHookRowUnchanged(r, before);
          if (site.refusal === "exit") expect(run.code).not.toBe(0);
          if (site.refusal === "owner") expect((site.asOwner ?? ownerUnblocked)(r)).toBe(true);
          else expect(wrote).toBe(false);
        });
      }

      test("a session row with a NULL secret_hash is refused and writes nothing", async () => {
        const { r, env } = await prepare();
        const db = new Database(join(r.home, ".devd", "devd.db"), { strict: true });
        db.run("UPDATE sessions SET secret_hash = NULL WHERE session_id = ?", [B]);
        db.close();
        const before = r.store((s) => s.getSession(B));
        const { run, wrote } = await attempt(r, ENV_OF(B, SECRET_B, env));
        expect(site.accepted(r, run)).toBe(false);
        expectHookRowUnchanged(r, before);
        if (site.refusal === "exit") expect(run.code).not.toBe(0);
        if (site.refusal === "owner") expect((site.asOwner ?? ownerUnblocked)(r)).toBe(true);
        else expect(wrote).toBe(false);
      });
    });
  }
});

describe("a session that ended", () => {
  /** Ends session B the way the card says: `devd stop`, or the process going away on its own. */
  const ended: [string, string, (r: Rig) => Promise<void>][] = [
    [
      "by devd stop",
      "stop",
      async (r) => {
        const run = await r.cli(["stop", "tl:q"], {});
        expect(run.code).toBe(0);
        expect(r.runner.stops).toEqual([B]);
      },
    ],
    [
      "by itself",
      "",
      async (r) => {
        // The unit is gone; the next `devd sessions` finds it and records the exit.
        r.runner.status_.set(B, "stopped");
        const run = await r.cli(["sessions"], {});
        expect(run.code).toBe(0);
        expect(r.runner.stops).toEqual([]);
      },
    ],
  ];
  for (const [label, reason, end] of ended) {
    test(`${label}: its earlier id and secret are refused and write nothing`, async () => {
      const r = rig();
      const first = await r.cli(["inbox"], ENV_OF(B, SECRET_B));
      expect(first.code).toBe(0);
      await end(r);
      const row = r.store((s) => s.getSession(B));
      expect(row?.status).toBe("gone");
      expect(row?.exit_reason ?? "").toBe(reason);
      const before = r.dump();
      const run = await r.cli(["inbox"], ENV_OF(B, SECRET_B));
      expect(run.code).not.toBe(0);
      expect(r.dump()).toBe(before);
    });
  }
});

describe("a session that ended with its own outcome", () => {
  const attemptOf = ["hq-store", "sessionAttempt", JSON.stringify({ session_id: B })];

  const reasons: ("done" | "blocked")[] = ["done", "blocked"];
  for (const reason of reasons) {
    test(`${reason}: only the retry of the outcome call is accepted`, async () => {
      const r = rig();
      r.store((s) => s.recordSessionExit(B, reason));
      const retry = await r.cli(attemptOf, ENV_OF(B, SECRET_B));
      expect(retry.out).toContain('"ok":true');
      const before = r.dump();
      for (const argv of [["inbox"], ["hq-store", "ping", "{}"], ["tell", "owner", "hi"]]) {
        const run = await r.cli(argv, ENV_OF(B, SECRET_B));
        expect(run.out).not.toContain('"ok":true');
        expect(run.code === 0 ? run.out : run.err).toContain("DEVD_SESSION_SECRET");
      }
      expect(r.dump()).toBe(before);
    });
  }

  test("stop: not even the retry is accepted", async () => {
    const r = rig();
    r.store((s) => s.recordSessionExit(B, "stop"));
    const run = await r.cli(attemptOf, ENV_OF(B, SECRET_B));
    expect(run.out).toContain('"ok":false');
    expect(run.out).toContain("DEVD_SESSION_SECRET");
  });
});
