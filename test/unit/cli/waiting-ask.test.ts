/** `devd waiting` with no condition asks the lead and waits on the reply; the verdict is that reply. */

import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import type { SessionSpec } from "../../../src/sessions/runner.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { produceRules } from "../../../src/tick/rules.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeReviewer } from "../../helpers/fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { checkoutDir, tempDir } from "../../helpers/tmp.ts";

const USAGE = { input_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 1 };
const KEY = "k";
const ENG = "00000000-0000-4000-8000-0000000000e1";
const TL = "00000000-0000-4000-8000-0000000000a1";
const VER = "00000000-0000-4000-8000-0000000000b1";
const NOPROJ = "00000000-0000-4000-8000-0000000000c1";
const T0 = 1_800_000_000_000;
const OLD =
  "# card\n\n## Open decisions\n\nnone\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: a\nC2 | kind: unit | assert: b\n\n## No real run\n\nThe store and the review run as fakes in the tests.\n";
const NEW = OLD.replace("assert: b", "assert: b changed");
const secretOf = (sid: string) => `secret-of-${sid}`;

/** Records the text of each resume: the first input of the resumed session. */
class Recorder extends StubRunner {
  readonly inputs: string[] = [];
  override async resume(s: Parameters<StubRunner["resume"]>[0], spec?: SessionSpec) {
    this.inputs.push(JSON.stringify(spec));
    return super.resume(s);
  }
}

function rig() {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  const repo = checkoutDir();
  mkdirSync(join(repo, ".devd"));
  writeFileSync(
    join(repo, ".devd", "config.json"),
    JSON.stringify({ lint: ["true"], test: ["true"], test_report: "junit.xml" }),
  );
  const keyFile = join(home, "linear.key");
  writeFileSync(keyFile, `${KEY}\n`);
  const configPath = join(home, ".devd", "config.json");
  writeFileSync(
    configPath,
    JSON.stringify({
      connections: {
        c: {
          kind: "linear",
          workspace: "w",
          team: "A",
          api_key_env: "DEVD_TEST_LINEAR_KEY",
          states: {
            ready: "Todo",
            in_progress: "In Progress",
            in_review: "In Review",
            done: "Done",
          },
        },
      },
      projects: { p: { repo, connection: "c" } },
      linear: { key_file: keyFile },
    }),
  );
  const loaded = loadConfig(configPath);
  if (!loaded.ok) throw new Error("config");
  const clock = new FakeClock(T0);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const runner = new Recorder();
  const add = (
    id: string,
    name: string,
    role: "engineer" | "tl",
    card: string | null,
    project: string,
    verifier = false,
  ) => {
    insertOpen(store, {
      session_id: id,
      name,
      role,
      card_id: card,
      project,
      machine: "hq",
      runtime: "fake",
      handle: id,
      cwd: tempDir(),
      status: "running",
      started_at: 1_000,
      secret_hash: hashSessionSecret(secretOf(id)),
      ...(verifier ? { verifier: true } : {}),
    });
    runner.status_.set(id, "running");
  };
  add(ENG, "eng:w_A-1", "engineer", "w_A-1", "p");
  add(TL, "tl:p", "tl", null, "p");
  add(VER, "ver:w_A-1", "engineer", "w_A-1", "p", true);
  add(NOPROJ, "eng:w_A-9", "engineer", "w_A-9", "p");
  const raw = new Database(join(home, ".devd", "devd.db"));
  raw.run("UPDATE sessions SET project = NULL WHERE session_id = ?", [NOPROJ]);
  raw.close();
  const fake = new FakeTracker([
    { id: "s-todo", name: "Todo" },
    { id: "s-prog", name: "In Progress" },
  ]);
  fake.put("A-1", "In Progress", "card one", OLD, { projectId: "p" });
  const { factory } = fakeFactory({ c: fake });
  const reviewer = new FakeReviewer(() =>
    ok({
      message: "VERDICT: PASS\nfine",
      usage: USAGE,
      structured: {
        verdict: "PASS",
        review_text: "VERDICT: PASS\nfine",
        untagged_slow_criteria: [],
        real_run_criteria: [],
        long_wait_criteria: [],
      },
    }),
  );
  const bodyFile = join(home, "body.md");
  writeFileSync(bodyFile, NEW);
  async function cli(who: string, argv: readonly string[]) {
    let out = "";
    let err = "";
    const env: Record<string, string> = {
      HOME: home,
      DEVD_TEST_LINEAR_KEY: KEY,
      DEVD_SESSION_ID: who,
      DEVD_SESSION_SECRET: secretOf(who),
      DEVD_PROJECT: "p",
    };
    const deps: CliDeps = {
      clock,
      env,
      cwd: repo,
      out: (t) => {
        out += t;
      },
      err: (t) => {
        err += t;
      },
      which: () => null,
      tracker: factory,
      reviewer: reviewer.factory(),
      verifyResults: storedVerifyResults,
      runner: () => {
        throw new Error("never");
      },
      git: gitRunner,
      codeHost: () => {
        throw new Error("never");
      },
      readStdin: async () => "",
    };
    const code = await main([...argv], deps);
    return { code, out, err };
  }
  const life: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    machines: { hq: { slots: 4 } },
    clock,
    lockDir: join(home, "locks"),
    rolesDir: tempDir(),
    ensure: async () => ({ ok: true, value: undefined }),
  };
  const ctx: TickCtx = {
    config: loaded.value,
    tracker: () => {
      throw new Error("no tracker");
    },
    unlocked: async (body) => body(),
    lockLost: null,
    store,
    life,
    version: "0.0.0",
    env: {},
    seams: {
      scan: async () => ({ exitCode: 0, stdout: JSON.stringify({ rows: [] }), stderr: "" }),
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
      httpGet: async () => ({ status: 200, body: "" }),
    },
    escalation: { to: [], afterTicks: 1 },
    tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  };
  const pass = async () => {
    clock.advance(60_000);
    await produceRules("p", ctx);
  };
  const asks = () =>
    store
      .messagesOf([ENG])
      .filter((m) => m.type === "ask" && m.from_addr === ENG && m.message_kind === "session-ask");
  const wait = () => store.getSession(ENG)?.wait_until ?? null;
  const propose = () =>
    cli(ENG, [
      "card",
      "propose",
      "A-1",
      "--body-file",
      bodyFile,
      "--reason",
      "r",
      "--project",
      "p",
    ]);
  const proposalId = () => String(store.eventsOfKind("card.proposed").at(-1)?.id ?? -1);
  return { store, runner, cli, pass, asks, wait, propose, proposalId, clock };
}

type Rig = ReturnType<typeof rig>;

/** The Engineer waits with no condition, proposes, and the tick stops it. */
async function stoppedWithProposal(r: Rig) {
  expect((await r.cli(ENG, ["waiting", "TL answer"])).code).toBe(0);
  expect((await r.propose()).code).toBe(0);
  // The proposal's own ask clears the wait; the Engineer waits again, as a real one does.
  expect((await r.cli(ENG, ["waiting", "TL answer"])).code).toBe(0);
  await r.pass();
  expect(r.runner.stops).toEqual([ENG]);
}

describe("devd waiting with no condition", () => {
  test("stores one ask to the lead and the wait reply:<id>; the line has the id", async () => {
    const r = rig();
    const res = await r.cli(ENG, ["waiting", "TL answer"]);
    expect(res.code).toBe(0);
    const [ask] = r.asks();
    expect(r.asks()).toHaveLength(1);
    expect(ask).toMatchObject({ from_addr: ENG, to_addr: "tl:p", text: "TL answer" });
    expect(r.wait()).toBe(`reply:${ask?.id}`);
    expect(res.out).toBe(`waiting: TL answer until reply:${ask?.id} (ask ${ask?.id} to tl:p)\n`);
  });

  test("a failed wait write leaves no ask", () => {
    const r = rig();
    const orig = r.store.setWait.bind(r.store);
    r.store.setWait = () => {
      throw new Error("forced");
    };
    expect(() => r.store.setReplyWait(ENG, "tl:p", "x", null)).toThrow("forced");
    r.store.setWait = orig;
    expect(r.asks()).toHaveLength(0);
  });

  test("a verifier and a session with no project are refused and store no ask", async () => {
    const r = rig();
    for (const who of [VER, NOPROJ]) {
      const res = await r.cli(who, ["waiting", "x"]);
      expect(res.code).not.toBe(0);
      expect(res.err).toMatch(/verifier|no project/);
      expect(res.err).not.toContain("send an ask");
    }
    expect(r.store.messagesOf([VER, NOPROJ, "tl:p"])).toHaveLength(0);
  });

  test("a wait with a condition stores no ask", async () => {
    const r = rig();
    expect((await r.cli(ENG, ["waiting", "x", "--until", "need:7"])).code).toBe(0);
    expect(r.asks()).toHaveLength(0);
    expect(r.wait()).toBe("need:7");
  });

  test("a repeat with the same text stores no second ask; after a reply it does", async () => {
    const r = rig();
    const first = await r.cli(ENG, ["waiting", "TL answer"]);
    const second = await r.cli(ENG, ["waiting", "TL answer"]);
    expect(second.out).toBe(first.out);
    expect(r.asks()).toHaveLength(1);
    const id = r.asks()[0]?.id ?? 0;
    expect((await r.cli(ENG, ["waiting", "another"])).code).toBe(0);
    expect(r.asks()).toHaveLength(2);
    r.store.addMessage({
      kind: "session-answer",
      type: "message",
      from: "tl:p",
      to: ENG,
      text: "ok",
      reply_to: r.asks()[1]?.id ?? 0,
    });
    await r.cli(ENG, ["waiting", "another"]);
    expect(r.asks()).toHaveLength(3);
    expect(r.asks()[2]?.id).not.toBe(id);
  });
});

/** The id of the ask that `devd card propose` stored. */
function proposalAskOf(store: Store): number {
  for (let id = store.maxMessageId(); id > 0; id--)
    if (store.getMessage(id)?.message_kind === "card-proposal") return id;
  return -1;
}

describe("the verdict of a proposal answers the wait", () => {
  test("accept resumes the stopped Engineer once, with the verdict as its input", async () => {
    const r = rig();
    await stoppedWithProposal(r);
    const ask = r.asks().at(-1);
    const res = await r.cli(TL, ["card", "accept", r.proposalId(), "--project", "p"]);
    expect(res.code).toBe(0);
    const verdict = r.store
      .messagesOf([ENG])
      .find((m) => m.message_kind === "card-proposal-accepted");
    expect(verdict).toMatchObject({ from_addr: "tl:p", to_addr: ENG, reply_to: ask?.id });
    await r.pass();
    await r.pass();
    expect(r.runner.resumes).toEqual([ENG]);
    expect(r.runner.inputs.join("\n")).toContain("was accepted");
  });

  test("reject resumes it once and the input says why", async () => {
    const r = rig();
    await stoppedWithProposal(r);
    const res = await r.cli(TL, [
      "card",
      "reject",
      r.proposalId(),
      "--reason",
      "no",
      "--project",
      "p",
    ]);
    expect(res.code).toBe(0);
    await r.pass();
    await r.pass();
    expect(r.runner.resumes).toEqual([ENG]);
    expect(r.runner.inputs.join("\n")).toContain("was rejected: no");
  });

  test("with no open reply wait, or an answered ask, the verdict goes to the card and answers the ask of the proposal", async () => {
    const r = rig();
    expect((await r.propose()).code).toBe(0);
    expect((await r.cli(TL, ["card", "accept", r.proposalId(), "--project", "p"])).code).toBe(0);
    const row = r.store
      .messagesOf(["eng:w_A-1"])
      .find((m) => m.message_kind === "card-proposal-accepted");
    expect(row).toMatchObject({ to_addr: "eng:w_A-1", reply_to: proposalAskOf(r.store) });

    const q = rig();
    expect((await q.propose()).code).toBe(0);
    expect((await q.cli(ENG, ["waiting", "TL answer"])).code).toBe(0);
    expect(q.asks()).toHaveLength(1);
    q.store.addMessage({
      kind: "session-answer",
      type: "message",
      from: "tl:p",
      to: ENG,
      text: "ok",
      reply_to: q.asks()[0]?.id ?? 0,
    });
    expect(
      (await q.cli(TL, ["card", "reject", q.proposalId(), "--reason", "no", "--project", "p"]))
        .code,
    ).toBe(0);
    const linked = q.store
      .messagesOf([ENG, "eng:w_A-1"])
      .find((m) => m.message_kind === "card-proposal-rejected");
    expect(linked).toMatchObject({ to_addr: "eng:w_A-1", reply_to: proposalAskOf(q.store) });
  });
});

describe("a reply to the ask a stop waits on", () => {
  test("devd answer prints the resume line; another ask or no link is not delivered", async () => {
    const r = rig();
    await r.cli(ENG, ["waiting", "TL answer"]);
    await r.pass();
    const ask = r.asks()[0]?.id ?? 0;
    const ok1 = await r.cli(TL, ["answer", String(ask), "go"]);
    expect(ok1.code).toBe(0);
    expect(ok1.out).toContain("will resume");
    expect(ok1.err).not.toContain("not delivered");
  });

  test("a tell with another --reply-to or none prints not delivered", async () => {
    const r = rig();
    await r.cli(ENG, ["waiting", "TL answer"]);
    await r.pass();
    const other = r.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: ENG,
      to: TL,
      text: "other",
    });
    for (const argv of [
      ["tell", ENG, "hi", "--reply-to", String(other)],
      ["tell", ENG, "hi"],
    ]) {
      const res = await r.cli(TL, argv);
      expect(res.code).not.toBe(0);
      expect(res.err).toContain("not delivered");
      expect(res.err).toContain("is stopped");
    }
  });

  test("a Done card gets the cannot-act line and no resume", async () => {
    const r = rig();
    await r.cli(ENG, ["waiting", "TL answer"]);
    await r.pass();
    const ask = r.asks()[0]?.id ?? 0;
    r.store.appendEvent("card.done", { card: "w_A-1" });
    r.store.upsertTrackerCard({
      connection: "c",
      linear_id: LinearId.parse("A-1"),
      title: "t",
      state_id: "s",
      state_name: "Done",
      url: "u",
      refreshed_at: 2,
    });
    const res = await r.cli(TL, ["answer", String(ask), "go"]);
    expect(res.err).toContain("cannot act");
    await r.pass();
    await r.pass();
    await r.pass();
    expect(r.runner.resumes).toEqual([]);
  });
});
