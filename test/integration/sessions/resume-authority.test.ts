import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EXIT_HQ_MISMATCH } from "../../../src/cli/deps.ts";
import { RESUME_POLICY_PROBE } from "../../../src/cli/hq-ops.ts";
import { EXIT_WORKER_KEY_REFUSED } from "../../../src/cli/worker-key-gate.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { evidenceBinding } from "../../../src/core/spec-evidence.ts";
import { LATEST_SCHEMA_VERSION, type Store } from "../../../src/core/store.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { engineerRepo, ID1 } from "../../helpers/engineer-repo.ts";
import { HQ_SSH, HqWorld, run, SID } from "../../helpers/hq-world.ts";
import { seedSpecState } from "../../helpers/spec-pass.ts";

const evidenceTarget = {
  origin: "https://evidence.example.org",
  credential_file: "/unused/reader.json",
  access_identity: "reader",
};

async function stopped() {
  const t = await engineerRepo();
  await t.spawn("A-1");
  await t.runner.drain();
  expect((await t.cli(["stop", "eng:A-1"])).code).toBe(0);
  t.db((s) =>
    s.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "owner",
      to: "eng:A-1",
      text: "Stop work until approved",
    }),
  );
  return t;
}

test("explicit owner resume delivers the current instruction and preserves the pending stop", async () => {
  const t = await stopped();
  const before = t.db((s) => s.pendingMessages(["eng:A-1", ID1]));
  expect(t.db((s) => s.getSession(ID1))).toMatchObject({ status: "gone", exit_reason: "stop" });
  expect((await t.cli(["resume", "eng:A-1", "--message", "Approval granted; continue"])).code).toBe(
    0,
  );
  expect(t.db((s) => s.getSession(ID1))?.status).toBe("running");
  const prompt = t.runner.resumes[0]?.spec.firstMessage ?? "";
  expect(prompt).toContain("Approval granted; continue");
  expect(prompt).toContain("Stop work until approved");
  expect(prompt).toContain(
    "Current resume instruction (verified caller owner): Approval granted; continue",
  );
  expect(t.db((s) => s.pendingMessages(["eng:A-1", ID1]))).toEqual(before);
  const hook = await t.cli(
    ["hook", "UserPromptSubmit"],
    t.repo.dir,
    { DEVD_SESSION_ID: ID1, DEVD_SESSION_SECRET: t.runner.secretOf(ID1) },
    "{}",
  );
  expect(hook.out).toBe("");
  expect(t.db((s) => s.pendingMessages(["eng:A-1", ID1]))).toEqual(before);
});

test("invalid caller does not confer authority and the resume is refused", async () => {
  const t = await stopped();
  const res = await t.cli(["resume", "eng:A-1", "--message", "continue"], t.repo.dir, {
    DEVD_SESSION_ID: "unknown",
    DEVD_SESSION_SECRET: "wrong",
  });
  expect(res.code).not.toBe(0);
  expect(t.runner.resumes).toEqual([]);
  expect(res.err).toContain("no valid resume instruction");
});

test("resume without an instruction is refused and names the pending message", async () => {
  const t = await stopped();
  const res = await t.cli(["resume", "eng:A-1"]);
  expect(res.code).not.toBe(0);
  expect(t.runner.resumes).toEqual([]);
  const id = t.db((s) => s.pendingMessages(["eng:A-1", ID1]))[0]?.id;
  expect(res.err).toContain(String(id));
});

test("only a live manager or the engineer's team lead may supply verified context", async () => {
  const cases: ReadonlyArray<readonly ["tl" | "em" | "engineer", string | null, boolean, boolean]> =
    [
      ["tl", "p1", true, true],
      ["tl", "other", true, false],
      ["engineer", "p1", true, false],
      ["em", null, true, true],
      ["tl", "p1", false, false],
    ];
  for (const [role, project, active, verified] of cases) {
    const t = await stopped();
    t.db((s) => {
      s.insertSession({
        session_id: "caller",
        name: "caller",
        role,
        project,
        card_id: null,
        machine: "hq",
        runtime: "fake",
        handle: "caller",
        cwd: t.repo.dir,
        status: active ? "running" : "gone",
        started_at: 1,
      });
      s.setSessionSecretHash("caller", hashSessionSecret("secret"));
    });
    const resumeEvents = t
      .db((s) => s.sessionEvents(ID1))
      .filter((e) => e.kind === "session.resume").length;
    const res = await t.cli(["resume", "eng:A-1", "--message", "continue"], t.repo.dir, {
      DEVD_SESSION_ID: "caller",
      DEVD_SESSION_SECRET: "secret",
    });
    expect(res.code === 0).toBe(verified);
    if (!verified) {
      expect(t.runner.resumes).toEqual([]);
      expect(
        t.db((s) => s.sessionEvents(ID1)).filter((e) => e.kind === "session.resume"),
      ).toHaveLength(resumeEvents);
      continue;
    }
    const prompt = t.runner.resumes[0]?.spec.firstMessage ?? "";
    expect(prompt).toContain("verified caller");
    const event = t.db((s) =>
      s
        .sessionEvents(ID1)
        .filter((e) => e.kind === "session.resume")
        .at(-1),
    );
    expect(event?.data.continuation === undefined).toBe(!verified);
  }
});

test("a later stop and resume cannot reuse the prior attempt's instruction", async () => {
  const t = await stopped();
  expect((await t.cli(["resume", "eng:A-1", "--message", "first approval"])).code).toBe(0);
  expect((await t.cli(["stop", "eng:A-1"])).code).toBe(0);
  const bare = await t.cli(["resume", "eng:A-1"]);
  expect(bare.code).not.toBe(0);
  expect(t.runner.resumes).toHaveLength(1);
  expect(bare.err).not.toContain("first approval");
});

test("inbox shows a new pending stop alongside the instruction without declaring it superseded", async () => {
  const t = await stopped();
  expect((await t.cli(["resume", "eng:A-1", "--message", "continue"])).code).toBe(0);
  t.db((s) =>
    s.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "owner",
      to: "eng:A-1",
      text: "Stop now",
    }),
  );
  const before = t.db((s) => s.pendingMessages(["eng:A-1", ID1]));
  const inbox = await t.cli(["inbox", "--peek"], t.repo.dir, {
    DEVD_SESSION_ID: ID1,
    DEVD_SESSION_SECRET: t.runner.secretOf(ID1),
  });
  expect(inbox.out).toContain("Stop now");
  expect(inbox.out).toContain("manager decision");
  expect(inbox.out).not.toContain("superseded");
  expect(t.db((s) => s.pendingMessages(["eng:A-1", ID1]))).toEqual(before);
});

test("authenticated inbox text shows verified continuation and preserves the JSON contract", async () => {
  const t = await stopped();
  expect((await t.cli(["resume", "eng:A-1", "--message", "Approval granted; continue"])).code).toBe(
    0,
  );
  const env = { DEVD_SESSION_ID: ID1, DEVD_SESSION_SECRET: t.runner.secretOf(ID1) };
  const before = t.db((s) => s.pendingMessages(["eng:A-1", ID1]));
  const inbox = await t.cli(["inbox", "--peek"], t.repo.dir, env);
  expect(inbox.code).toBe(0);
  expect(inbox.out).toContain("Stop work until approved");
  expect(inbox.out).toContain(
    "Current resume instruction (verified caller owner): Approval granted; continue",
  );
  const json = await t.cli(["inbox", "--json", "--peek"], t.repo.dir, env);
  expect(JSON.parse(json.out)).toEqual({ messages: before });
  expect(t.db((s) => s.pendingMessages(["eng:A-1", ID1]))).toEqual(before);
});

const ADDR = "eng:A-1";

const pending = (t: Awaited<ReturnType<typeof stopped>>) =>
  t.db((s) => s.pendingMessages([ADDR, ID1]));

test("an explicit stop with an ordinary message stays gone, writes no resume and keeps the message", async () => {
  const t = await stopped();
  const resumesBefore = t
    .db((s) => s.sessionEvents(ID1))
    .filter((e) => e.kind === "session.resume");
  t.db((s) =>
    s.addMessage({
      kind: "owner-line",
      type: "message",
      from: "owner",
      to: ADDR,
      text: "carry on",
    }),
  );
  const before = pending(t);
  for (const cmd of ["poll", "sessions", "tick"]) expect((await t.cli([cmd])).code).toBe(0);
  expect(t.runner.resumes).toEqual([]);
  expect(t.db((s) => s.getSession(ID1))).toMatchObject({ status: "gone", exit_reason: "stop" });
  expect(t.db((s) => s.sessionEvents(ID1)).filter((e) => e.kind === "session.resume")).toEqual(
    resumesBefore,
  );
  expect(pending(t)).toEqual(before);
  expect(before.map((m) => m.text)).toContain("carry on");
});

test("a message-driven resume says authority is unresolved and never says superseded", async () => {
  const t = await engineerRepo();
  await t.spawn("A-1");
  t.runner.kill(ID1);
  t.db((s) => s.recordSessionExit(ID1, null));
  t.db((s) =>
    s.addMessage({
      kind: "owner-line",
      type: "message",
      from: "owner",
      to: ADDR,
      text: "Stop work now",
    }),
  );
  expect((await t.cli(["tick"])).code).toBe(0);
  expect(t.runner.resumes).toHaveLength(1);
  const prompt = t.runner.resumes[0]?.spec.firstMessage ?? "";
  expect(prompt).toContain("Stop work now");
  expect(prompt).toContain("Authority for these pending instructions is unresolved");
  expect(prompt).not.toContain("superseded");
  // The resume text carries the instruction and acks it with the wake.
  expect(t.db((s) => s.messagesOf([ADDR, ID1])).map((m) => m.text)).toContain("Stop work now");
});

test("a current stop after a continuation is not undone by a message", async () => {
  const t = await stopped();
  expect((await t.cli(["resume", ADDR, "--message", "continue"])).code).toBe(0);
  expect(t.runner.resumes).toHaveLength(1);
  expect((await t.cli(["stop", ADDR])).code).toBe(0);
  t.db((s) =>
    s.addMessage({
      kind: "owner-line",
      type: "message",
      from: "owner",
      to: ADDR,
      text: "please go on",
    }),
  );
  const before = pending(t);
  for (const cmd of ["poll", "sessions", "tick"]) expect((await t.cli([cmd])).code).toBe(0);
  expect(t.runner.resumes).toHaveLength(1);
  expect(t.db((s) => s.getSession(ID1))).toMatchObject({ status: "gone", exit_reason: "stop" });
  expect(pending(t)).toEqual(before);
});

test("a crash recovery with a pending message resumes once", async () => {
  const t = await engineerRepo();
  await t.spawn("A-1");
  t.runner.kill(ID1);
  t.db((s) => s.recordSessionExit(ID1, null));
  t.db((s) =>
    s.addMessage({
      kind: "owner-line",
      type: "message",
      from: "owner",
      to: ADDR,
      text: "use blue",
    }),
  );
  for (const cmd of ["tick", "tick", "poll"]) expect((await t.cli([cmd])).code).toBe(0);
  expect(t.runner.resumes).toHaveLength(1);
  expect(t.db((s) => s.messagesOf([ADDR, ID1])).map((m) => m.text)).toContain("use blue");
});

test("a resume lists the older pending messages by id as older than the current instruction", async () => {
  const t = await stopped();
  t.db((s) =>
    s.addMessage({
      kind: "owner-line",
      type: "message",
      from: "owner",
      to: ADDR,
      text: "hold on",
    }),
  );
  const before = pending(t);
  expect(before).toHaveLength(2);
  expect((await t.cli(["resume", ADDR, "--message", "go"])).code).toBe(0);
  const prompt = t.runner.resumes[0]?.spec.firstMessage ?? "";
  expect(prompt).toContain("Current resume instruction (verified caller owner): go");
  for (const m of before)
    expect(prompt).toContain(`id ${m.id} (before the current resume): ${m.text}`);
  expect(prompt).toContain("the current resume instruction takes precedence");
  expect(pending(t)).toEqual(before);
});

test("a resume with no pending message writes no pending section", async () => {
  const t = await engineerRepo();
  await t.spawn("A-1");
  await t.runner.drain();
  expect((await t.cli(["stop", ADDR])).code).toBe(0);
  expect((await t.cli(["resume", ADDR, "--message", "go"])).code).toBe(0);
  const prompt = t.runner.resumes[0]?.spec.firstMessage ?? "";
  expect(prompt).toBe(
    "go\n\nContinuation facts:\nCard A-1: Greet the user\n\nThe app greets the user by name.\n\n## Acceptance criteria\nC1 | kind: pre-merge | assert: It greets.\nReview: unknown; run devd review --card A-1\nVerification: unknown (ship carry readiness unavailable); run devd verify --card A-1 --check .devd/check.json\nFull verification: unknown (ship carry readiness unavailable); run devd verify --full --card A-1\nLanding: unknown; run devd ship A-1\nDelivery: unknown; the card has not landed",
  );
});

test("a direct worker resume cannot bypass headquarters admission", async () => {
  const t = await stopped();
  const path = join(t.repo.home, ".devd", "config.json");
  const config = JSON.parse(readFileSync(path, "utf8"));
  writeFileSync(path, JSON.stringify({ ...config, hq: HQ_SSH }));
  const hq = new HqWorld(new FakeClock(t.clock.now()));
  hq.workerKey = true;
  t.machine.transport = hq;
  const hqPath = join(hq.home, ".devd", "config.json");
  const hqConfig = JSON.parse(readFileSync(hqPath, "utf8"));
  const resume = () => t.cli(["resume", "eng:A-1", "--message", "continue"]);
  const legacy = { repo: t.repo.dir };
  const scoped = { ...legacy, spec: { evidence: { sandbox: evidenceTarget } } };
  writeFileSync(hqPath, JSON.stringify({ ...hqConfig, projects: { p1: legacy } }));
  expect((await resume()).err).toContain("run this Engineer resume on headquarters for admission");
  hq.store((store) => store.deleteSession(SID));
  const text = t.db((store) => store.latestCardText("A-1"));
  if (text === null) throw new Error("missing local review text");
  t.db((store) => store.saveCardText({ ...text, description: `${text.description}\nChanged.` }));
  expect((await resume()).err).toContain("run this Engineer resume on headquarters for admission");
  expect(t.runner.resumes).toEqual([]);
  // The restored text is a new revision; its review is a new PASS.
  t.db((store) => {
    store.saveCardText(text);
    seedSpecState(store, text.card_id, "PASS");
  });
  expect((await resume()).code).toBe(0);
  expect((await t.cli(["stop", "eng:A-1"])).code).toBe(0);
  t.db((store) => store.appendEvent("worker.placed-by-headquarters", { session: ID1 }));
  expect((await resume()).err).toContain("run this Engineer resume on headquarters for admission");
  writeFileSync(hqPath, JSON.stringify({ ...hqConfig, projects: { p1: scoped } }));
  expect((await resume()).err).toContain("run this Engineer resume on headquarters for admission");

  const row = t.db((store) => store.getSession(ID1));
  if (row === null) throw new Error("missing stopped session");
  hq.store((store) => {
    store.insertSession({
      session_id: row.session_id,
      name: row.name,
      role: "engineer",
      project: "p1",
      card_id: "A-1",
      machine: "w1",
      runtime: row.runtime,
      handle: row.handle,
      cwd: row.cwd,
      status: "gone",
      started_at: row.started_at,
    });
  });
  const denied = await resume();
  expect(denied.code).toBe(1);
  expect(denied.err).toContain("run this Engineer resume on headquarters for admission");
  expect(t.runner.resumes).toHaveLength(1);
  expect(t.db((store) => store.getSession(ID1))?.status).toBe("gone");

  writeFileSync(hqPath, JSON.stringify({ ...hqConfig, projects: { p1: legacy, other: scoped } }));
  expect((await resume()).code).toBe(0);
  expect(t.runner.resumes).toHaveLength(2);
  const policyReplies = hq.calls.flatMap((call, index) => {
    if (!call.argv.some((arg) => arg.startsWith(`${RESUME_POLICY_PROBE}=`))) return [];
    expect(hq.exitCodes[index]).toBe(0);
    return [JSON.parse(hq.replies[index] ?? "").value.worker_resume_policy];
  });
  expect(policyReplies).toEqual([
    "refused",
    "local",
    "local",
    "local",
    "refused",
    "refused",
    "confirmed",
  ]);
});

test("a worker can resume its locally approved legacy session while headquarters is unavailable", async () => {
  const t = await stopped();
  const path = join(t.repo.home, ".devd", "config.json");
  const config = JSON.parse(readFileSync(path, "utf8"));
  writeFileSync(path, JSON.stringify({ ...config, hq: HQ_SSH }));
  const hq = new HqWorld(new FakeClock(t.clock.now()));
  hq.failIf = () => ({ kind: "unreachable", detail: "headquarters is offline" });
  t.machine.transport = hq;
  const resume = () => t.cli(["resume", "eng:A-1", "--message", "continue"]);
  const text = t.db((store) => store.latestCardText("A-1"));
  if (text === null) throw new Error("missing local review text");
  t.db((store) => {
    store.addSpecReview({
      card_id: "A-1",
      round: store.specReviewsForCard("A-1").length + 1,
      verdict: "PASS",
      reply: "VERDICT: PASS",
      draft_sha256: createHash("sha256").update(text.description).digest("hex"),
      draft: null,
    });
    seedSpecState(store, "A-1", "PASS");
  });
  expect((await resume()).code).toBe(0);
  expect((await t.cli(["stop", "eng:A-1"])).code).toBe(0);
  const worker = await t.cli(
    ["worker", "resume"],
    t.repo.dir,
    {},
    JSON.stringify({ session_id: ID1, message: "coordinator continuation" }),
  );
  expect(worker.code).toBe(0);
  expect((await t.cli(["stop", "eng:A-1"])).code).toBe(0);
  expect((await resume()).err).toContain("run this Engineer resume on headquarters for admission");
  expect(t.runner.resumes).toHaveLength(2);
});

test("a reachable headquarters refusing a schema mismatch disables both local launch fallbacks", async () => {
  const t = await stopped();
  const draft = t.tracker.descriptions.get("A-2");
  if (draft === undefined) throw new Error("missing local review text");
  t.db((store) =>
    store.saveCardText({
      card_id: LinearId.parse("A-2"),
      connection: "one",
      title: "Wave at the user",
      description: draft,
      saved_at: t.clock.now(),
    }),
  );
  const path = join(t.repo.home, ".devd", "config.json");
  const config = JSON.parse(readFileSync(path, "utf8"));
  writeFileSync(path, JSON.stringify({ ...config, hq: HQ_SSH }));
  const hq = new HqWorld(new FakeClock(t.clock.now()));
  hq.workerKey = true;
  hq.store((store) => store.deleteSession(SID));
  hq.override = () => ({ DEVD_HQ_SCHEMA: String(LATEST_SCHEMA_VERSION + 1) });
  t.machine.transport = hq;
  const resume = () => t.cli(["resume", "eng:A-1", "--message", "continue"]);
  const start = () => t.cli(["spawn", "engineer", "--card", "A-2", "--project", "p1"]);
  expect((await resume()).err).toContain("run this Engineer resume on headquarters for admission");
  expect((await start()).err).toContain("headquarters");
  expect(hq.exitCodes).toEqual([EXIT_HQ_MISMATCH, EXIT_HQ_MISMATCH]);
  expect(t.runner.resumes).toEqual([]);
  expect(t.db((store) => store.listSessions().some((row) => row.card_id === "A-2"))).toBe(false);
  hq.override = () => ({});
  expect((await resume()).code).toBe(0);
  expect((await t.cli(["stop", "eng:A-1"])).code).toBe(0);
  expect(await start()).toMatchObject({ code: 0 });
});

test("a worker without tracker configuration cannot bypass headquarters' known tracker scope", async () => {
  const t = await stopped();
  const localPath = join(t.repo.home, ".devd", "config.json");
  const config = JSON.parse(readFileSync(localPath, "utf8"));
  writeFileSync(
    localPath,
    JSON.stringify({ ...config, hq: HQ_SSH, projects: { p1: { repo: t.repo.dir } } }),
  );
  const hq = new HqWorld(new FakeClock(t.clock.now()));
  hq.workerKey = true;
  hq.tracker = () => t.tracker;
  hq.store((store) => store.deleteSession(SID));
  t.machine.transport = hq;
  const centralPath = join(hq.home, ".devd", "config.json");
  const central = JSON.parse(readFileSync(centralPath, "utf8"));
  writeFileSync(
    centralPath,
    JSON.stringify({
      ...central,
      projects: {
        p1: { repo: "/r/fixture/legacy", connection: "one" },
        other: {
          repo: "/r/fixture/scoped",
          connection: "one",
          spec: { evidence: { staging: evidenceTarget } },
        },
      },
    }),
  );
  writeFileSync(join(hq.home, ".devd", "poll.env"), "K1=fixture-reader\n");
  for (const key of ["A-1", "A-2"]) {
    const id = LinearId.parse(key);
    const text = t.tracker.descriptions.get(id);
    if (text === undefined) throw new Error("missing locally approved text");
    t.db((store) =>
      store.saveCardText({
        card_id: id,
        connection: "one",
        title: key,
        description: text,
        saved_at: t.clock.now(),
      }),
    );
    t.tracker.put(key, "Todo", key, `${text}\nUnreviewed change.`, {
      projectId: "p1",
      projectName: "p1",
    });
  }
  expect((await t.cli(["resume", "eng:A-1", "--message", "continue"])).code).toBe(1);
  expect((await t.cli(["spawn", "engineer", "--card", "A-2", "--project", "p1"])).code).toBe(1);
  expect(t.runner.resumes).toEqual([]);
  expect(t.db((store) => store.newestEngineerSession("A-2"))).toBeNull();
  expect(hq.replies.map((reply) => JSON.parse(reply).value.worker_resume_policy)).toEqual([
    "refused",
    "refused",
  ]);

  const actor = "00000000-0000-4000-8000-00000000007a";
  const secret = "fixture-actor";
  const centralEngineer = {
    session_id: ID1,
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p1",
    machine: "w1",
    runtime: "claude",
    handle: "fixture",
    cwd: t.repo.dir,
    status: "gone",
    started_at: 1,
  } satisfies Parameters<Store["insertSession"]>[0];
  const localActor = {
    ...centralEngineer,
    session_id: actor,
    name: "fixture-caller",
    status: "running",
  } satisfies Parameters<Store["insertSession"]>[0];
  t.db((store) => {
    store.insertSession({ ...localActor, machine: "hq" });
    store.setSessionSecretHash(actor, hashSessionSecret(secret));
  });
  hq.store((store) => {
    store.insertSession(centralEngineer);
    store.insertSession(localActor);
    store.setSessionSecretHash(actor, hashSessionSecret("different-at-headquarters"));
  });
  const resume = ["resume", ID1, "--message", "continue"];
  const cardReads = () => t.tracker.calls.filter((call) => call.op === "card");
  const before = { calls: hq.calls.length, reads: cardReads().length };
  const rawHandoff = await run(["hq-store", "ping", "{}"], {
    home: hq.home,
    clock: hq.clock,
    tracker: () => t.tracker,
    env: {
      SSH_ORIGINAL_COMMAND: "fixture-worker-key-call",
      DEVD_HANDOFF_SESSION_ID: actor,
      DEVD_SESSION_SECRET: "invalid",
      [RESUME_POLICY_PROBE]: JSON.stringify({ session: ID1, card: "A-1", project: "p1" }),
    },
  });
  expect(rawHandoff.code).toBe(EXIT_WORKER_KEY_REFUSED);
  expect(cardReads()).toHaveLength(before.reads);
  for (const identity of ["DEVD_SESSION_ID", "DEVD_HANDOFF_SESSION_ID"]) {
    const bad = await t.cli(resume, t.repo.dir, {
      [identity]: actor,
      DEVD_SESSION_SECRET: "invalid",
    });
    expect(bad.code).toBe(1);
    expect(hq.calls).toHaveLength(before.calls);
    expect(cardReads()).toHaveLength(before.reads);
  }
  const handoff = { DEVD_HANDOFF_SESSION_ID: actor, DEVD_SESSION_SECRET: secret };
  expect((await t.cli(resume, t.repo.dir, handoff)).code).toBe(1);
  expect(hq.calls).toHaveLength(before.calls + 1);
  expect(hq.calls.at(-1)?.argv).toContain(`DEVD_SESSION_ID=${actor}`);
  expect(hq.calls.at(-1)?.argv.join(" ")).not.toContain(secret);
  expect(hq.calls.at(-1)?.opts.stdin).toBe(`${secret}\n`);
  expect(cardReads()).toHaveLength(before.reads);

  hq.store((store) => store.setSessionSecretHash(actor, hashSessionSecret(secret)));
  await t.cli(resume, t.repo.dir, handoff);
  expect(JSON.parse(hq.replies.at(-1) ?? "{}").value.worker_resume_policy).toBe("confirmed");
  expect(cardReads().slice(before.reads)).toEqual([expect.objectContaining({ id: "A-1" })]);
  expect(t.runner.resumes).toEqual([]);
});

test("tracked evidence approval cannot start or resume a card after a tracker transfer with the same text", async () => {
  const t = await stopped();
  const path = join(t.repo.home, ".devd", "config.json");
  const config = JSON.parse(readFileSync(path, "utf8"));
  const target = evidenceTarget;
  config.projects.p1 = {
    ...config.projects.p1,
    tracker_project: "tracker-project-id",
    spec: { evidence: { staging: target } },
  };
  writeFileSync(path, JSON.stringify(config));
  for (const card of ["A-1", "A-2"]) {
    const draft = t.tracker.descriptions.get(card);
    if (draft === undefined) throw new Error("test card has no text");
    t.tracker.put(card, "Todo", "Greet the user", draft, {
      projectId: "tracker-project-id",
      projectName: "Original tracker project",
    });
    t.db((store) => {
      const draft_sha256 = createHash("sha256").update(draft).digest("hex");
      const round = store.specReviewsForCard(card).length + 1;
      const attempt = store.startSpecEvidenceAttempt({
        card,
        project: "p1",
        environment: "staging",
        binding: evidenceBinding(target),
        draft_sha256,
      });
      store.addSpecReview({
        card_id: card,
        round,
        verdict: "PASS",
        reply: "VERDICT: PASS",
        draft_sha256,
        draft,
      });
      seedSpecState(store, card, "PASS", draft);
      store.linkSpecEvidenceReview(attempt.id, round);
    });
  }
  const invalid = { DEVD_SESSION_ID: "unknown", DEVD_SESSION_SECRET: "wrong", DEVD_ROLE: "tl" };
  for (const args of [
    ["resume", "eng:A-1", "--message", "continue"],
    ["spawn", "engineer", "--card", "A-2", "--project", "p1"],
  ]) {
    const result = await t.cli(args, t.repo.dir, invalid);
    expect(result.code).toBe(1);
    expect(result.err).toContain("DEVD_SESSION_ID unknown is not a known session");
  }
  expect(t.runner.resumes).toEqual([]);
  expect(t.db((store) => store.newestEngineerSession("A-2"))).toBeNull();
  expect((await t.cli(["resume", "eng:A-1", "--message", "continue"])).code).toBe(0);
  expect((await t.cli(["stop", "eng:A-1"])).code).toBe(0);
  for (const card of ["A-1", "A-2"]) {
    t.tracker.put(card, "Todo", "Greet the user", t.tracker.descriptions.get(card), {
      projectId: "another-id",
      projectName: "Different tracker project",
    });
  }
  const resume = await t.cli(["resume", "eng:A-1", "--message", "continue"]);
  const spawn = await t.cli(["spawn", "engineer", "--card", "A-2", "--project", "p1"]);
  expect(resume.code).toBe(1);
  expect(spawn.code).toBe(1);
  expect(resume.err).toContain("A-1 is not in the tracker project configured for p1");
  expect(spawn.err).toContain("A-2 is not in the tracker project configured for p1");
  expect(t.runner.resumes).toHaveLength(1);
  expect(t.db((store) => store.newestEngineerSession("A-2"))).toBeNull();
});

test("legacy approval cannot start or resume a card after a transfer into an evidence project", async () => {
  const t = await stopped();
  const path = join(t.repo.home, ".devd", "config.json");
  const config = JSON.parse(readFileSync(path, "utf8"));
  config.projects.p1.tracker_project = "old-project";
  config.projects.scoped = {
    ...config.projects.p1,
    tracker_project: "new-project",
    spec: { evidence: { staging: evidenceTarget } },
  };
  writeFileSync(path, JSON.stringify(config));
  for (const card of ["A-1", "A-2"]) {
    const text = t.tracker.descriptions.get(card);
    if (text === undefined) throw new Error("missing original description");
    t.approveSpec(card);
    t.tracker.put(card, "Todo", "Greet the user", text, { projectId: "new-project" });
  }
  const resume = await t.cli(["resume", "eng:A-1", "--message", "continue"]);
  const spawn = await t.cli(["spawn", "engineer", "--card", "A-2", "--project", "p1"]);
  expect(resume.code).toBe(1);
  expect(spawn.code).toBe(1);
  expect(resume.err).toContain("A-1 is not in the tracker project configured for p1");
  expect(spawn.err).toContain("A-2 is not in the tracker project configured for p1");
  expect(t.runner.resumes).toHaveLength(0);
  expect(t.db((store) => store.newestEngineerSession("A-2"))).toBeNull();

  const description = t.tracker.descriptions.get("A-2");
  if (description === undefined) throw new Error("missing transferred draft");
  t.db((store) =>
    store.saveCardText({
      card_id: LinearId.parse("A-2"),
      title: "Greet the user",
      description,
      connection: "one",
      saved_at: t.clock.now(),
    }),
  );
  delete config.projects.p1.connection;
  writeFileSync(path, JSON.stringify(config));
  const requests: readonly [readonly string[], string][] = [
    [["resume", "eng:A-1", "--message", "continue"], "A-1"],
    [["spawn", "engineer", "--card", "A-2", "--project", "p1"], "A-2"],
  ];
  for (const [command, card] of requests) {
    const refused = await t.cli(command);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain(`no longer owns the saved tracker connection for ${card}`);
  }
});
