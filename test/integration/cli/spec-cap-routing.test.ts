import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { pushOwnerMessages } from "../../../src/poll/owner-push.ts";
import { recoverFor } from "../../../src/sessions/lifecycle.ts";
import type { SessionRunner } from "../../../src/sessions/runner.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeReviewer, FakeSpecReviewer } from "../../helpers/fake-reviewer.ts";
import { boxOf, EMPTY, SPINNER } from "../../helpers/pane-fixtures.ts";
import { withDeadline } from "../../helpers/race.ts";
import { sendOnly } from "../../helpers/send-only-transport.ts";
import { seedSpecState } from "../../helpers/spec-pass.ts";
import { checkoutDir, tempDir } from "../../helpers/tmp.ts";

/** Spec review refuses a draft with no numbered criteria, as spawn does. */
const CRITERIA =
  "\n## Open decisions\n\nnone\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: x\n";

const USAGE = { input_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 1 };

/** The reply with each \`draft\` quote replaced by the first line of the draft in the prompt. */
const quoteDraft = (prompt: string, message: string): string =>
  message.replaceAll("`draft`", `\`${/\n```\n([^\n]*)\n/.exec(prompt)?.[1] ?? ""}\``);

function world() {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ connections: {}, projects: {} }),
  );
  const dbPath = join(home, ".devd", "devd.db");
  const dir = checkoutDir();
  const reviewer = new FakeReviewer((prompt) =>
    ok({ message: quoteDraft(prompt, "VERDICT: FAIL\n- [high] E1 `draft`\n"), usage: USAGE }),
  );
  const cli = async (argv: readonly string[], env: Record<string, string> = {}) => {
    let out = "";
    const deps: CliDeps = {
      clock: new FakeClock(1_000),
      env: { HOME: home, ...env },
      cwd: dir,
      out: (t) => {
        out += t;
      },
      err: () => {},
      which: () => null,
      tracker: () => {
        throw new Error("no tracker");
      },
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
    const code = await main(argv, deps);
    return { code, out };
  };
  let n = 0;
  const fail = async (card: string) => {
    const path = join(dir, `d${++n}`);
    writeFileSync(path, `draft ${n}\n${CRITERIA}`);
    return (await cli(["review", "spec", path, "--card", card])).code;
  };
  const withStore = <T>(f: (s: Store) => T): T => {
    const opened = Store.open(dbPath, new FakeClock(1));
    if (!opened.ok) throw new Error(opened.error.kind);
    try {
      return f(opened.value);
    } finally {
      opened.value.close();
    }
  };
  // The failed spec reviews of the card since its last series reset.
  const count = (card: string) =>
    withStore((s) => {
      const after = Number(
        s
          .eventsOfKind("spec.series-reset")
          .filter((e) => e.data.card === card)
          .at(-1)?.data.after_round ?? 0,
      );
      return s.specReviewsForCard(card).filter((r) => r.round > after).length;
    });
  const capAsk = (card: string) =>
    withStore((s) =>
      Number(s.eventsOfKind("spec.cap-asked").findLast((e) => e.data.card === card)?.data.message),
    );
  const session = (id: string, name: string, role: "em" | "tl") =>
    withStore((s) =>
      s.insertSession({
        session_id: id,
        name,
        role,
        card_id: null,
        project: role === "tl" ? "p1" : null,
        machine: "m",
        runtime: "claude",
        handle: id,
        cwd: "/w",
        status: "running",
        started_at: 1,
      }),
    );
  return { home, dbPath, cli, fail, withStore, count, capAsk, session };
}

async function capped(w: ReturnType<typeof world>, card: string) {
  for (let i = 0; i < 3; i++) expect(await w.fail(card)).toBe(1);
}

test("a spec review run to the cap leaves the ask with the EM and the owner with nothing", async () => {
  const w = world();
  const { home, cli } = w;
  const opened = Store.open(w.dbPath, new FakeClock(1));
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const pushes: string[] = [];
  mkdirSync(join(home, "locks"));
  const push = () =>
    pushOwnerMessages({
      store,
      clock: new FakeClock(1_800_000_000_000),
      config: { owner_push: { transport_url: "http://owner.test" } },
      env: {},
      transport: sendOnly(async ({ text }) => {
        pushes.push(text);
        return ok(1);
      }),
      lockDir: join(home, "locks"),
      warn: () => {},
    });
  try {
    await push();
    await capped(w, "A-1");
    await push();
    const em = await cli(["messages", "em"]);
    expect(em.out).toContain("ask");
    expect(em.out).toContain("did not pass after 3 rounds");
    expect((await cli(["messages", "owner"])).out).not.toContain("-> owner");
    expect(pushes.filter((t) => t.includes("did not pass"))).toHaveLength(0);
  } finally {
    store.close();
  }
});

test("devd answer from an EM session resets the card's count; a waive ask answer does not", async () => {
  const w = world();
  w.session("s-em", "em", "em");
  await capped(w, "A-1");
  await capped(w, "B-1");
  expect([w.count("A-1"), w.count("B-1")]).toEqual([3, 3]);
  const waive = w.withStore((s) =>
    s.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "s-tl",
      to: "em",
      text: "waive F1 of A-1?",
    }),
  );
  const env = { DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: "s-em" };
  expect((await w.cli(["answer", String(waive), "yes"], env)).code).toBe(0);
  expect(w.count("A-1")).toBe(3);
  expect((await w.cli(["answer", String(w.capAsk("A-1")), "keep it"], env)).code).toBe(0);
  expect([w.count("A-1"), w.count("B-1")]).toEqual([0, 3]);
  expect(await w.fail("A-1")).toBe(1);
  expect(w.count("A-1")).toBe(1);
});

test("devd answer from the owner or a TL session leaves the count and no EM answers", async () => {
  const w = world();
  w.session("s-tl", "tl:p1", "tl");
  await capped(w, "A-1");
  await capped(w, "B-1");
  expect([w.count("A-1"), w.count("B-1")]).toEqual([3, 3]);
  const tl = await w.cli(["answer", String(w.capAsk("A-1")), "go on"], {
    DEVD_SESSION_SECRET: "test-secret",
    DEVD_SESSION_ID: "s-tl",
  });
  expect(tl.code).toBe(0);
  const owner = await w.cli(["answer", String(w.capAsk("B-1")), "go on"]);
  expect(owner.code).toBe(0);
  expect([w.count("A-1"), w.count("B-1")]).toEqual([3, 3]);
  const from = w.withStore((s) => [
    s.answerTo(w.capAsk("A-1"))?.from_addr,
    s.answerTo(w.capAsk("B-1"))?.from_addr,
  ]);
  expect(from).toEqual(["s-tl", "owner"]);
});

function requireStore(db: string, clock: FakeClock): Store {
  // Opened as the CLI opens it, so the manager acks the same rows it reads.
  const opened = Store.openAt(db, { projects: { p1: {} } }, clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  return opened.value;
}

function seedCapped(store: Store, card: string): void {
  for (let round = 1; round <= 3; round++) {
    store.addSpecReview({
      card_id: card,
      round,
      verdict: "FAIL",
      reply: "VERDICT: FAIL\n- [high] old finding\n",
      draft_sha256: String(round),
      draft: `old draft ${round}`,
    });
    seedSpecState(store, card, "FAIL", `old draft ${round}`);
  }
}

test("a fresh spec-cap notice reaches an idle manager on a later tick", async () => {
  const home = tempDir();
  const clock = new FakeClock(1_000_000);
  const repo = tempDir();
  mkdirSync(join(home, ".devd", "waits"), { recursive: true });
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "claude-sonnet-5-5",
      projects: { p1: { repo: "/repo" } },
    }),
  );
  const db = join(home, ".devd", "devd.db");
  const opened = Store.open(db, clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  for (const [id, role, project] of [
    ["tl-id", "tl", "p1"],
    ["em-id", "em", null],
    ["eng-id", "engineer", "p1"],
  ]) {
    if (typeof id !== "string" || (role !== "tl" && role !== "em" && role !== "engineer"))
      throw new Error("fixture");
    opened.value.insertSession({
      session_id: id,
      name: role === "em" ? "em" : role === "tl" ? "tl:p1" : "eng:A-2",
      role,
      card_id: null,
      project: project ?? null,
      machine: "hq",
      runtime: "fake",
      handle: id,
      cwd: home,
      status: "running",
      started_at: 1,
      secret_hash: hashSessionSecret(`${id}-secret`),
    });
  }
  opened.value.setIdleSince("em-id", clock.now());
  opened.value.close();
  const typed: string[] = [];
  let box = "";
  let busy = false;
  let failPane = false;
  // Each refused cap review now opens a blocker of the card; the blocker's own delivery is not what
  // this test proves, so a tick starts with none open and the notice is the only message to the TL.
  const tick = async () => {
    const raw = new Database(db);
    raw.run(
      "UPDATE blockers SET state = 'closed', substate = 'closed', deadline_at = NULL WHERE state = 'open'",
    );
    raw.close();
    return cli(["tick"]);
  };
  let pausePane: (() => Promise<void>) | null = null;
  const unexpected = async (): Promise<never> => {
    throw new Error("unexpected");
  };
  const runner: SessionRunner = {
    start: unexpected,
    stop: unexpected,
    resume: unexpected,
    idle: unexpected,
    machineSessions: async () => ok([]),
    outsideWork: unexpected,
    detach: unexpected,
    once: unexpected,
    status: async () => ok("running"),
    usage: async () => ok(null),
    buckets: async () => ok(null),
    activity: async () => ok({ quiet_s: 0, tool_running: false }),
    pane: async () => {
      if (failPane) throw new Error("fake pane failure");
      if (pausePane !== null) await pausePane();
      return ok(busy ? SPINNER : box === "" ? EMPTY : boxOf(box));
    },
    sendKeys: async (_ref, keys) => {
      if (typeof keys === "object") {
        box = keys.text;
        typed.push(keys.text);
      } else if (keys === "Enter") box = "";
      return ok(undefined);
    },
  };
  const reviewer = new FakeSpecReviewer((prompt) =>
    ok({
      message: quoteDraft(prompt, "VERDICT: FAIL\n- [high] Missing retry boundary in `draft`\n"),
      usage: USAGE,
    }),
  );
  const cli = async (args: string[], id = "tl-id") => {
    let out = "";
    let error = "";
    const deps: CliDeps = {
      clock,
      env: { HOME: home, DEVD_SESSION_ID: id, DEVD_SESSION_SECRET: `${id}-secret` },
      cwd: repo,
      out: (t) => {
        out += t;
      },
      err: (t) => {
        error += t;
      },
      which: () => null,
      tracker: () => {
        throw new Error("no tracker");
      },
      reviewer: reviewer.factory(),
      verifyResults: storedVerifyResults,
      runner: () => runner,
      git: gitRunner,
      codeHost: () => {
        throw new Error("no code host");
      },
      readStdin: async () => "",
      noRecover: true,
    };
    const code = await main(args, deps);
    return { code, out, error };
  };
  for (let n = 1; n <= 3; n++) {
    const file = join(home, `draft-${n}.md`);
    writeFileSync(file, `draft ${n}\n${CRITERIA}`);
    const result = await cli(["review", "spec", file, "--card", "A-1"]);
    expect(result.code).toBe(1);
  }
  const check = Store.open(db, clock);
  if (!check.ok) throw new Error(check.error.kind);
  const notices = check.value.eventsOfKind("spec.cap-noticed");
  expect(notices).toHaveLength(1);
  const id = Number(notices[0]?.data.message);
  expect(
    check.value.eventsOfKind("message.pointer-pushed").map((e) => e.data.message),
  ).not.toContain(id);
  expect(check.value.getMessage(id)?.acked_at).toBeNull();
  expect(typed).not.toContain(`devd: new message ${id} from tl:p1; run devd inbox`);
  check.value.close();
  expect((await tick()).code).toBe(0);
  const delivered = requireStore(db, clock);
  expect(delivered.eventsOfKind("message.pointer-pushed").map((e) => e.data.message)).toContain(id);
  expect(typed).toContain(`devd: new message ${id} from tl:p1; run devd inbox`);
  expect(delivered.getMessage(id)?.acked_at).toBeNull();
  delivered.close();
  const inbox = await cli(["inbox", "--peek"], "em-id");
  expect(inbox.code).toBe(0);
  expect(inbox.out).toContain("devd review spec-decide A-1");
  expect(inbox.out).toContain("A-1");
  expect(inbox.out).toContain("E1. Missing retry boundary in");
  expect(inbox.out).not.toContain("Invalid structured spec review");
  const decisionArgs = [
    "review",
    "spec-decide",
    "A-1",
    "--choice",
    "scope",
    "--reason",
    "narrow scope",
  ];
  expect((await cli(decisionArgs, "eng-id")).code).not.toBe(0);
  const before = requireStore(db, clock);
  expect(before.eventsOfKind("spec.decision")).toHaveLength(0);
  expect(before.getMessage(id)?.acked_at).toBeNull();
  before.close();
  expect((await cli(decisionArgs, "em-id")).code).toBe(0);
  const decided = requireStore(db, clock);
  expect(decided.eventsOfKind("spec.decision")).toHaveLength(1);
  expect(decided.eventsOfKind("spec.decision")[0]?.data).toMatchObject({
    card: "A-1",
    choice: "scope",
    notice: id,
    by: "em-id",
  });
  decided.close();
  expect((await cli(["ack", String(id)], "em-id")).code).toBe(0);
  // Older capped series can predate a notice; entering the gate creates it after commit.
  const legacy = requireStore(db, clock);
  seedCapped(legacy, "B-1");
  legacy.close();
  const refused = await cli(["review", "spec", join(home, "draft-3.md"), "--card", "B-1"]);
  expect(refused.error).toContain("refused spec-cap");
  // The notice's pointer waits for the spacing after the earlier ones.
  clock.advance(301_000);
  expect((await tick()).code).toBe(0);
  const gateStore = requireStore(db, clock);
  const gateNotices = gateStore
    .eventsOfKind("spec.cap-noticed")
    .filter((e) => e.data.card === "B-1");
  expect(gateNotices).toHaveLength(1);
  const gateId = Number(gateNotices[0]?.data.message);
  expect(gateStore.eventsOfKind("message.pointer-pushed").map((e) => e.data.message)).toContain(
    gateId,
  );
  expect(typed).toContain(`devd: new message ${gateId} from tl:p1; run devd inbox`);
  gateStore.close();
  await cli(["review", "spec", join(home, "draft-3.md"), "--card", "B-1"]);
  const duplicate = requireStore(db, clock);
  expect(
    duplicate.eventsOfKind("spec.cap-noticed").filter((e) => e.data.card === "B-1"),
  ).toHaveLength(1);
  expect(
    duplicate.eventsOfKind("message.pointer-pushed").filter((e) => e.data.message === gateId),
  ).toHaveLength(1);
  duplicate.close();
  expect((await cli(["ack", String(gateId)], "em-id")).code).toBe(0);
  const busyStore = requireStore(db, clock);
  seedCapped(busyStore, "C-1");
  busyStore.close();
  busy = true;
  await cli(["review", "spec", join(home, "draft-3.md"), "--card", "C-1"]);
  const pending = requireStore(db, clock);
  const busyId = Number(
    pending.eventsOfKind("spec.cap-noticed").find((e) => e.data.card === "C-1")?.data.message,
  );
  expect(busyId).toBeGreaterThan(0);
  expect(pending.eventsOfKind("message.pointer-pushed").map((e) => e.data.message)).not.toContain(
    busyId,
  );
  expect(pending.getMessage(busyId)?.acked_at).toBeNull();
  expect(typed).not.toContain(`devd: new message ${busyId} from tl:p1; run devd inbox`);
  pending.close();
  busy = false;
  clock.advance(301_000);
  const recoveryStore = requireStore(db, clock);
  await recoverFor(
    "em",
    {
      store: recoveryStore,
      runner,
      clock,
      lockDir: join(home, ".devd", "locks"),
      rolesDir: tempDir(),
      waitsDir: join(home, ".devd", "waits"),
      typeInto: async (_row, text) => {
        typed.push(text);
        return null;
      },
    },
    {},
  );
  expect(typed).toContain(`devd: new message ${busyId} from tl:p1; run devd inbox`);
  expect(recoveryStore.getMessage(busyId)?.acked_at).toBeNull();
  recoveryStore.close();
  expect((await cli(["ack", String(busyId)], "em-id")).code).toBe(0);
  const waitStore = requireStore(db, clock);
  seedCapped(waitStore, "D-1");
  waitStore.close();
  const waitFile = join(home, ".devd", "waits", "em-id.lock");
  writeFileSync(waitFile, JSON.stringify({ pid: process.pid, token: "test" }));
  await cli(["review", "spec", join(home, "draft-3.md"), "--card", "D-1"]);
  const waiting = requireStore(db, clock);
  const waitId = Number(
    waiting.eventsOfKind("spec.cap-noticed").find((e) => e.data.card === "D-1")?.data.message,
  );
  expect(waitId).toBeGreaterThan(0);
  expect(waiting.eventsOfKind("message.pointer-pushed").map((e) => e.data.message)).not.toContain(
    waitId,
  );
  expect(waiting.getMessage(waitId)?.acked_at).toBeNull();
  expect(typed).not.toContain(`devd: new message ${waitId} from tl:p1; run devd inbox`);
  waiting.close();
  rmSync(waitFile);
  clock.advance(3_601_000);
  const afterWait = requireStore(db, clock);
  await recoverFor(
    "em",
    {
      store: afterWait,
      runner,
      clock,
      lockDir: join(home, ".devd", "locks"),
      rolesDir: tempDir(),
      waitsDir: join(home, ".devd", "waits"),
      typeInto: async (_row, text) => {
        typed.push(text);
        return null;
      },
    },
    {},
  );
  expect(typed).toContain(`devd: new message ${waitId} from tl:p1; run devd inbox`);
  afterWait.close();
  expect((await cli(["ack", String(waitId)], "em-id")).code).toBe(0);
  const failStore = requireStore(db, clock);
  seedCapped(failStore, "E-1");
  failStore.close();
  failPane = true;
  clock.advance(3_601_000);
  await cli(["review", "spec", join(home, "draft-3.md"), "--card", "E-1"]);
  const failedPush = await tick();
  expect(failedPush.code).toBe(1);
  const deferred = requireStore(db, clock);
  const deferredId = Number(
    deferred.eventsOfKind("spec.cap-noticed").find((e) => e.data.card === "E-1")?.data.message,
  );
  expect(deferredId).toBeGreaterThan(0);
  expect(deferred.eventsOfKind("message.pointer-pushed").map((e) => e.data.message)).not.toContain(
    deferredId,
  );
  expect(deferred.getMessage(deferredId)?.acked_at).toBeNull();
  deferred.close();
  failPane = false;
  const retry = requireStore(db, clock);
  await recoverFor(
    "em",
    {
      store: retry,
      runner,
      clock,
      lockDir: join(home, ".devd", "locks"),
      rolesDir: tempDir(),
      waitsDir: join(home, ".devd", "waits"),
      typeInto: async (_row, text) => {
        typed.push(text);
        return null;
      },
    },
    {},
  );
  expect(typed).toContain(`devd: new message ${deferredId} from tl:p1; run devd inbox`);
  retry.close();
  expect((await cli(["ack", String(deferredId)], "em-id")).code).toBe(0);
  const overlapStore = requireStore(db, clock);
  seedCapped(overlapStore, "F-1");
  seedCapped(overlapStore, "G-1");
  overlapStore.close();
  await Promise.all([
    cli(["review", "spec", join(home, "draft-3.md"), "--card", "F-1"]),
    cli(["review", "spec", join(home, "draft-3.md"), "--card", "F-1"]),
  ]);
  clock.advance(3_601_000);
  // The idle cards above stood for ten passes: their stall blockers are not what this step tests.
  expect((await tick()).code).toBe(0);
  const overlap = requireStore(db, clock);
  expect(
    overlap.eventsOfKind("spec.cap-noticed").filter((e) => e.data.card === "F-1"),
  ).toHaveLength(1);
  const overlapId = Number(
    overlap.eventsOfKind("spec.cap-noticed").find((e) => e.data.card === "F-1")?.data.message,
  );
  overlap.close();
  expect((await cli(["ack", String(overlapId)], "em-id")).code).toBe(0);
  const raw = new Database(db);
  raw.run(
    "CREATE TRIGGER fail_notice BEFORE INSERT ON events WHEN NEW.kind = 'spec.cap-noticed' BEGIN SELECT RAISE(ABORT, 'notice write failed'); END",
  );
  raw.close();
  expect(
    (await cli(["review", "spec", join(home, "draft-3.md"), "--card", "G-1"])).error,
  ).toContain("notice write failed");
  const failed = requireStore(db, clock);
  expect(failed.eventsOfKind("spec.cap-noticed").filter((e) => e.data.card === "G-1")).toHaveLength(
    0,
  );
  expect(failed.pendingMessages(["em"]).filter((m) => m.text.includes("G-1"))).toHaveLength(0);
  failed.close();
  const repair = new Database(db);
  repair.run("DROP TRIGGER fail_notice");
  repair.close();
  // Older unacked messages are pointed first, so the manager reads them before the notice under test.
  const emRead = requireStore(db, clock);
  emRead.ackMessages(
    emRead.pendingMessages(["em", "em-id"]).map((m) => m.id),
    ["em", "em-id"],
  );
  emRead.close();
  await cli(["review", "spec", join(home, "draft-3.md"), "--card", "G-1"]);
  clock.advance(3_601_000);
  expect((await tick()).code).toBe(0);
  const retried = requireStore(db, clock);
  const retriedId = Number(
    retried.eventsOfKind("spec.cap-noticed").find((e) => e.data.card === "G-1")?.data.message,
  );
  expect(retriedId).toBeGreaterThan(0);
  expect(retried.eventsOfKind("message.pointer-pushed").map((e) => e.data.message)).toContain(
    retriedId,
  );
  retried.close();
  expect((await cli(["ack", String(retriedId)], "em-id")).code).toBe(0);
  // The race below is about the manager's own notice, so the TL's older unacked messages are read first.
  const tlRead = requireStore(db, clock);
  tlRead.ackMessages(
    tlRead.pendingMessages(["tl:p1", "tl-id"]).map((m) => m.id),
    ["tl:p1", "tl-id"],
  );
  tlRead.ackMessages(
    tlRead.pendingMessages(["em", "em-id"]).map((m) => m.id),
    ["em", "em-id"],
  );
  tlRead.close();
  const raceSeed = requireStore(db, clock);
  seedCapped(raceSeed, "I-1");
  raceSeed.close();
  let signalStarted = () => {};
  let releasePane = () => {};
  const started = new Promise<void>((resolve) => {
    signalStarted = resolve;
  });
  const release = new Promise<void>((resolve) => {
    releasePane = resolve;
  });
  pausePane = async () => {
    signalStarted();
    await release;
  };
  await cli(["review", "spec", join(home, "draft-3.md"), "--card", "I-1"]);
  clock.advance(301_000);
  const raceReview = tick();
  const racing = requireStore(db, clock);
  let raceId = 0;
  try {
    await withDeadline("pane reached", started, 2000);
    raceId = Number(
      racing.eventsOfKind("spec.cap-noticed").find((e) => e.data.card === "I-1")?.data.message,
    );
    expect(raceId).toBeGreaterThan(0);
    await recoverFor(
      "em",
      {
        store: racing,
        runner,
        clock,
        lockDir: join(home, ".devd", "locks"),
        rolesDir: tempDir(),
        waitsDir: join(home, ".devd", "waits"),
        typeInto: async (_row, text) => {
          typed.push(text);
          return null;
        },
      },
      {},
    );
  } finally {
    pausePane = null;
    releasePane();
    await withDeadline("tick finished", raceReview, 2000);
  }
  expect(racing.eventsOfKind("spec.cap-noticed").filter((e) => e.data.card === "I-1")).toHaveLength(
    1,
  );
  expect(
    typed.filter((text) => text === `devd: new message ${raceId} from tl:p1; run devd inbox`)
      .length,
  ).toBeGreaterThanOrEqual(1);
  expect(racing.getMessage(raceId)?.acked_at).toBeNull();
  racing.close();
  const revised = join(home, "draft-4.md");
  writeFileSync(revised, `a changed scope\n${CRITERIA}`);
  expect((await cli(["review", "spec", revised, "--card", "A-1"])).error).not.toContain(
    "refused spec-cap",
  );
  const fallback = requireStore(db, clock);
  seedCapped(fallback, "H-1");
  fallback.setIdleSince("tl-id", clock.now());
  fallback.close();
  const offline = new Database(db);
  offline.run("UPDATE sessions SET status = 'gone' WHERE session_id = 'em-id'");
  offline.close();
  await cli(["review", "spec", join(home, "draft-3.md"), "--card", "H-1"]);
  await tick();
  const leadNotice = requireStore(db, clock);
  const leadEvent = leadNotice.eventsOfKind("spec.cap-noticed").find((e) => e.data.card === "H-1");
  expect(leadEvent?.data.to).toBe("tl:p1");
  const leadId = Number(leadEvent?.data.message);
  expect(leadNotice.eventsOfKind("message.pointer-pushed").map((e) => e.data.message)).toContain(
    leadId,
  );
  expect(typed).toContain(`devd: new message ${leadId} from tl:p1; run devd inbox`);
  leadNotice.close();
});

test("a real EM session answer stops unanswered reminders", async () => {
  const w = world();
  w.session("s-em", "em", "em");
  const ask = w.withStore((s) =>
    s.addMessage({ kind: "session-ask", type: "ask", from: "s-tl", to: "em", text: "decision" }),
  );
  const result = await w.cli(["answer", String(ask), "approved"], {
    DEVD_SESSION_SECRET: "test-secret",
    DEVD_SESSION_ID: "s-em",
  });
  expect(result.code).toBe(0);
  const opened = Store.open(w.dbPath, new FakeClock(11 * 60_000 + 1000));
  if (!opened.ok) throw new Error(opened.error.kind);
  expect(opened.value.answerTo(ask)?.from_addr).toBe("s-em");
  opened.value.remindUnansweredEm(10);
  expect(opened.value.messagesOf(["em"]).filter((m) => m.from_addr === "poll")).toHaveLength(0);
  opened.value.close();
});
