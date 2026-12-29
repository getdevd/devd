import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AskWorkerDeps } from "../../../src/cli/ask-worker.ts";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { tickPass } from "../../../src/cli/tick.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { err, ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { answerAsks } from "../../../src/poll/answerer.ts";
import type { SessionRunner } from "../../../src/sessions/runner.ts";
import { sessionsLock } from "../../../src/sessions/spawn.ts";
import { liveSender } from "../../helpers/live-sender.ts";
import { NO_GIT, StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const LEASE = 60_000;

/** Loads the worker when a test runs, so a tree without it fails by assertion, not at import. */
async function run(deps: AskWorkerDeps, req: { kind: string; ask?: number }) {
  const mod = await import("../../../src/cli/ask-worker.ts").catch(() => null);
  expect(mod).not.toBeNull();
  if (mod === null) throw new Error("no ask worker");
  return mod.runAskWorker(deps, req);
}
const QUOTE = "Deploys to staging need no owner approval.";
const USAGE = {
  input_tokens: 11,
  cache_read_tokens: 22,
  cache_creation_tokens: 33,
  output_tokens: 44,
};
type Once = SessionRunner["once"];
type Reply = { raw: unknown; model?: string } | { fail: string };

/** A one-shot call whose reply the test decides; the raw value goes through the caller's schema. */
const fakeOnce =
  (run: (prompt: string) => Promise<Reply>): Once =>
  async (req) => {
    const out = await run(req.prompt);
    if ("fail" in out) return err({ kind: "once-failed", detail: out.fail });
    return ok({
      value: req.schema.parse(out.raw),
      usage: USAGE,
      ...(out.model === undefined ? {} : { model: out.model }),
    });
  };
const ANSWER = { action: "answer", quote: QUOTE, text: "Yes, deploy." };

function rig() {
  const home = tempDir();
  writeFileSync(join(home, "decisions.md"), `${QUOTE}\n`);
  const clock = new FakeClock(1_000_000);
  const opened = Store.open(":memory:", clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  expect("claimAsk" in store).toBe(true);
  const file = (text = "may I deploy to staging?", card?: string): number => {
    liveSender(store, "eng:A-1");
    return store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "eng:A-1",
      to: "owner",
      text,
      class: "owner-decision",
      ask_kind: "owner-decision",
      ...(card === undefined ? {} : { card_id: card }),
    });
  };
  const prompts: string[] = [];
  const answering = (before?: () => void, model: string | null = "claude-test"): Once =>
    fakeOnce(async (prompt) => {
      prompts.push(prompt);
      before?.();
      return { raw: ANSWER, ...(model === null ? {} : { model }) };
    });
  const deps = (once: Once, worker = "w1"): AskWorkerDeps => ({
    store,
    clock,
    runner: { once },
    model: "m",
    home,
    cwd: home,
    worker,
    leaseMs: LEASE,
  });
  const calls = () => store.eventsOfKind("ask.call");
  return { home, clock, store, file, prompts, answering, deps, calls };
}

describe("claimAsk", () => {
  test("leases an ask, counts attempts, and gives up after the cap", () => {
    const r = rig();
    const id = r.file();
    const first = r.store.claimAsk("owner-decision", "a", LEASE);
    expect(first?.id).toBe(id);
    expect(first?.attempts).toBe(1);
    expect(r.store.claimAsk("owner-decision", "b", LEASE)).toBeNull();
    r.clock.advance(LEASE + 1);
    expect(r.store.claimAsk("owner-decision", "b", LEASE)?.attempts).toBe(2);
    r.clock.advance(LEASE + 1);
    expect(r.store.claimAsk("owner-decision", "c", LEASE)?.attempts).toBe(3);
    r.clock.advance(LEASE + 1);
    expect(r.store.claimAsk("owner-decision", "d", LEASE)).toBeNull();
    expect(r.store.claimAsk("owner-decision", "d", LEASE)).toBeNull();
    expect(r.store.eventsOfKind("ask.worker-gave-up")).toHaveLength(1);
    expect(r.store.getMessage(id)?.applied_at ?? null).toBeNull();
  });

  test("offers only the named ask, and never the answerer's claimed asks twice", () => {
    const r = rig();
    const a = r.file("one");
    const b = r.file("two");
    expect(r.store.claimAsk("owner-decision", "w", LEASE, b)?.id).toBe(b);
    expect(r.store.claimAsk("owner-decision", "w", LEASE, b)).toBeNull();
    expect(r.store.claimAsk("owner-decision", "w", LEASE)?.id).toBe(a);
  });
});

describe("runAskWorker", () => {
  test("a throwing runner and an ok:false result leave the ask open with a lease", async () => {
    for (const how of ["throws", "fails"]) {
      const r = rig();
      const id = r.file();
      const bad = fakeOnce(async () => {
        if (how === "throws") throw new Error("boom");
        return { fail: "no model" };
      });
      const res = await run(r.deps(bad), { kind: "owner-decision" });
      expect(res.outcome).toBe("failed");
      const [call] = r.calls();
      expect(r.calls()).toHaveLength(1);
      expect(call?.data).toMatchObject({
        ask: id,
        outcome: "error",
        answer: null,
        input_tokens: null,
        output_tokens: null,
        cache_read_tokens: null,
        cache_write_tokens: null,
        model: null,
        attempt: 1,
      });
      expect(String(call?.data.error)).toContain(how === "throws" ? "boom" : "no model");
      expect(r.store.getMessage(id)?.lease_owner).toBe("w1");
      expect(r.store.getMessage(id)?.applied_at ?? null).toBeNull();
      // The old answerer path never offers an ask it already claimed.
      liveSender(r.store, "eng:B-1");
      const old = r.store.addMessage({
        kind: "session-ask",
        type: "ask",
        from: "eng:B-1",
        to: "em",
        text: "old path",
      });
      expect(r.store.answerableAsks("em", 10)).toEqual([old]);
      expect(r.store.claimAnswerBatch("em", [old], "2026-01-01", 10)).toEqual([old]);
      expect(r.store.answerableAsks("em", 10)).toEqual([]);
      expect((await run(r.deps(r.answering(), "w2"), { kind: "owner-decision" })).outcome).toBe(
        "none",
      );
      r.clock.advance(LEASE + 1);
      const again = await run(r.deps(r.answering(), "w2"), { kind: "owner-decision" });
      expect(again.outcome).toBe("applied");
      expect(r.store.getMessage(id)?.attempts).toBe(2);
    }
  });

  test("stores one ask.call event that matches the call", async () => {
    const r = rig();
    const id = r.file();
    const res = await run(r.deps(r.answering()), { kind: "owner-decision" });
    expect(res.outcome).toBe("applied");
    expect(r.calls()).toHaveLength(1);
    const data = r.calls()[0]?.data;
    expect(data).toMatchObject({
      ask: id,
      kind: "owner-decision",
      outcome: "ok",
      input_hash: createHash("sha256")
        .update(r.prompts[0] ?? "")
        .digest("hex"),
      input_tokens: 11,
      output_tokens: 44,
      cache_read_tokens: 22,
      cache_write_tokens: 33,
      model: "claude-test",
      attempt: 1,
    });
    expect(String(data?.answer)).toContain("Yes, deploy.");
    const m = r.store.getMessage(id);
    expect(m?.applied_at).not.toBeNull();
    expect(m?.attempts).toBe(1);
    expect(r.store.hasReplyRow(id)).toBe(true);
    // A second run finds nothing and makes no model call.
    const once = r.answering();
    expect((await run(r.deps(once), { kind: "owner-decision" })).outcome).toBe("none");
    expect(r.prompts).toHaveLength(1);
  });

  test("an escalate answer stores a skip and ends the lease", async () => {
    const r = rig();
    const id = r.file();
    const esc = fakeOnce(async () => ({ raw: { action: "escalate", quote: "", text: "" } }));
    expect((await run(r.deps(esc), { kind: "owner-decision" })).outcome).toBe("skipped");
    expect(r.store.getMessage(id)?.lease_owner ?? null).toBeNull();
    expect(r.store.eventsOfKind("ask.apply-skipped")).toHaveLength(1);
  });

  test("a result with no model stores model null", async () => {
    const r = rig();
    r.file();
    await run(r.deps(r.answering(undefined, null)), { kind: "owner-decision" });
    expect(r.calls()[0]?.data.model).toBeNull();
  });

  test("skips the apply when the card ended after the claim", async () => {
    const r = rig();
    const id = r.file("q", "A-1");
    const moved = () =>
      r.store.appendEvent("card.moved", { card: "A-1", state: "done", actor: "tick" });
    const res = await run(r.deps(r.answering(moved)), { kind: "owner-decision" });
    expect(res.outcome).toBe("skipped");
    expect(r.store.hasReplyRow(id)).toBe(false);
    expect(r.store.getMessage(id)?.applied_at ?? null).toBeNull();
    expect(r.store.getMessage(id)?.lease_owner ?? null).toBeNull();
    expect(r.store.eventsOfKind("ask.apply-skipped")).toHaveLength(1);

    const same = rig();
    const sid = same.file("q", "A-1");
    same.store.appendEvent("card.moved", { card: "A-1", state: "done", actor: "tick" });
    const ok1 = await run(same.deps(same.answering()), { kind: "owner-decision" });
    expect(ok1.outcome).toBe("applied");
    expect(same.store.getMessage(sid)?.applied_at).not.toBeNull();
  });

  test("skips the apply when the ask was answered by hand or the lease was taken over", async () => {
    const hand = rig();
    const a = hand.file();
    const byHand = () =>
      hand.store.addMessage({
        kind: "session-answer",
        type: "message",
        from: "owner",
        to: "eng:A-1",
        text: "no",
        reply_to: a,
      });
    expect((await run(hand.deps(hand.answering(byHand)), { kind: "owner-decision" })).outcome).toBe(
      "skipped",
    );
    expect(hand.store.getMessage(a)?.applied_at ?? null).toBeNull();
    expect(hand.store.eventsOfKind("ask.apply-skipped")).toHaveLength(1);

    const took = rig();
    const b = took.file();
    const takeover = () => {
      took.clock.advance(LEASE + 1);
      took.store.claimAsk("owner-decision", "w9", LEASE);
    };
    expect(
      (await run(took.deps(took.answering(takeover)), { kind: "owner-decision" })).outcome,
    ).toBe("skipped");
    expect(took.store.hasReplyRow(b)).toBe(false);
    expect(took.store.getMessage(b)?.applied_at ?? null).toBeNull();
    expect(took.store.getMessage(b)?.lease_owner).toBe("w9");
    expect(took.store.eventsOfKind("ask.apply-skipped")).toHaveLength(1);
  });

  test("an escalation or a quote not in the decisions applies nothing", async () => {
    const r = rig();
    const id = r.file();
    const bad = fakeOnce(async () => ({ raw: { action: "answer", quote: "made up", text: "x" } }));
    expect((await run(r.deps(bad), { kind: "owner-decision" })).outcome).toBe("skipped");
    expect(r.store.hasReplyRow(id)).toBe(false);
    expect(r.calls()).toHaveLength(1);
  });

  test("a tick pass completes while the model call blocks", async () => {
    const r = rig();
    r.file();
    const home = tempDir();
    mkdirSync(join(home, ".devd"), { recursive: true });
    const lockDir = join(home, ".devd", "locks");
    const stub = new StubRunner();
    const life = {
      store: r.store,
      runner: stub,
      clock: r.clock,
      lockDir,
      rolesDir: tempDir(),
      waitsDir: join(home, ".devd", "waits"),
      typeInto: async () => null,
    };
    const cli: CliDeps = {
      clock: r.clock,
      env: { HOME: home },
      cwd: home,
      out: () => {},
      err: () => {},
      which: () => null,
      tracker: () => {
        throw new Error("not used");
      },
      reviewer: () => {
        throw new Error("not used");
      },
      verifyResults: storedVerifyResults,
      runner: () => stub,
      git: () => NO_GIT,
      codeHost: () => {
        throw new Error("not used");
      },
      readStdin: async () => "",
    };
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered: () => void = () => {};
    const inside = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const blocking = fakeOnce(async () => {
      entered();
      await gate;
      return { raw: ANSWER };
    });
    const worker = run(r.deps(blocking), { kind: "owner-decision" });
    try {
      // A worker that ends before the model call began ends the wait, so the test reports it.
      const first = await Promise.race([inside.then(() => "in"), worker.then(() => "ended")]);
      expect(first).toBe("in");
      const pass = await tickPass(cli, {}, life, main);
      expect(pass.kind).not.toBe("skipped");
      expect(r.store.eventsOfKind("tick.skipped")).toHaveLength(0);
      const sessions = await sessionsLock(life, 0);
      expect(sessions.ok).toBe(true);
      if (sessions.ok) sessions.value.release();
    } finally {
      release();
      expect((await worker).outcome).toBe("applied");
    }
  });
});

describe("the scope-extension switch", () => {
  const KIND = "scope-extension";
  const poll = (r: ReturnType<typeof rig>, once: Once, listed: () => readonly string[]) =>
    answerAsks({
      store: r.store,
      clock: r.clock,
      runner: { once },
      answerer: { model: "claude-test", daily_cap: 100 },
      askWorkerKinds: listed,
      projects: ["devd"],
      home: r.home,
      cwd: r.home,
    });
  const items = (id: number) => ({ items: [{ id, ...ANSWER }] });
  const fileKind = (r: ReturnType<typeof rig>, kind: string, text = "may I deploy to staging?") => {
    liveSender(r.store, "eng:A-1");
    return r.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "eng:A-1",
      to: "tl:devd",
      text,
      ask_kind: kind,
    });
  };
  const worker = (r: ReturnType<typeof rig>, once: Once, kinds: string[]) => ({
    ...r.deps(once),
    listedKinds: kinds,
  });

  test("C1: a listed kind is left to the worker, even for a batch claimed before the switch", async () => {
    // Control: unlisted, the poll answerer claims the ask on a fresh copy.
    const control = rig();
    const c = fileKind(control, KIND);
    await poll(
      control,
      fakeOnce(async () => ({ raw: items(c) })),
      () => [],
    );
    expect(control.store.eventsOfKind("answerer.batch")).toHaveLength(1);
    expect(control.store.eventsOfKind("answerer.reply")).toHaveLength(1);

    const r = rig();
    const id = fileKind(r, KIND);
    const other = fileKind(r, "owner-decision");
    let listed: string[] = [];
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered: () => void = () => {};
    const inside = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const polling = poll(
      r,
      fakeOnce(async () => {
        entered();
        await held;
        return { raw: items(id) };
      }),
      () => listed,
    );
    await inside;
    const batch = r.store.eventsOfKind("answerer.batch");
    expect(batch).toHaveLength(1);
    expect(batch[0]?.data).toMatchObject({ ask_ids: expect.arrayContaining([id]) });
    listed = [KIND];
    release();
    await polling;
    expect(r.store.hasAutoReply(id)).toBe(false);
    expect(r.store.eventsOfKind("answerer.reply")).toHaveLength(0);
    // A later poll pass makes no claim on the listed ask.
    await poll(
      r,
      fakeOnce(async () => ({ raw: items(id) })),
      () => listed,
    );
    expect(r.store.eventsOfKind("answerer.batch")).toHaveLength(1);
    // The worker answers it with the quote and sets applied_at.
    const res = await run(worker(r, r.answering(), [KIND]), { kind: KIND });
    expect(res.outcome).toBe("applied");
    expect(r.store.getMessage(id)?.applied_at).not.toBeNull();
    expect(r.store.getMessage(id)?.to_addr).toBe("tl:devd");
    expect(r.store.eventsOfKind("ask.call")).toHaveLength(1);
    expect(r.prompts[0]).toContain(QUOTE);
    // The worker takes no ask of another kind.
    expect((await run(worker(r, r.answering(), [KIND]), { kind: "owner-decision" })).outcome).toBe(
      "none",
    );
    expect(r.store.getMessage(other)?.applied_at ?? null).toBeNull();
    expect(r.store.eventsOfKind("ask.call")).toHaveLength(1);
  });

  test("C1: the poll reads the kind list from the config file when it stores a reply", async () => {
    const mod = await import("../../../src/cli/poll.ts");
    expect(typeof mod.liveAskWorkerKinds).toBe("function");
    const r = rig();
    const id = fileKind(r, KIND);
    const file = join(r.home, "config.json");
    const write = (kinds: string[]) =>
      writeFileSync(file, JSON.stringify({ claude_model: "m", ask_worker: { kinds } }));
    write([]);
    const loaded = loadConfig(file);
    if (!loaded.ok) throw new Error("config");
    await poll(
      r,
      fakeOnce(async () => {
        write([KIND]);
        return { raw: items(id) };
      }),
      () => mod.liveAskWorkerKinds(r.home, loaded.value),
    );
    expect(r.store.eventsOfKind("answerer.batch")).toHaveLength(1);
    expect(r.store.hasAutoReply(id)).toBe(false);
    expect(r.store.eventsOfKind("answerer.reply")).toHaveLength(0);
  });

  test("C1: an ask of another kind is still claimed by the poll answerer", async () => {
    const r = rig();
    const other = fileKind(r, "owner-decision");
    await poll(
      r,
      fakeOnce(async () => ({ raw: items(other) })),
      () => [KIND],
    );
    expect(r.store.eventsOfKind("answerer.batch")).toHaveLength(1);
  });

  test("C2: an escalation leaves the ask with its role and stores no reply", async () => {
    const r = rig();
    const id = fileKind(r, KIND);
    const esc = fakeOnce(async () => ({ raw: { action: "escalate", quote: "", text: "" } }));
    const res = await run(worker(r, esc, [KIND]), { kind: KIND, ask: id });
    expect(res.outcome).toBe("skipped");
    expect(res.outcome === "skipped" && res.ask).toBe(id);
    const m = r.store.getMessage(id);
    expect(m?.to_addr).toBe("tl:devd");
    expect(m?.acked_at ?? null).toBeNull();
    expect(m?.applied_at ?? null).toBeNull();
    expect(r.store.hasReplyRow(id)).toBe(false);
  });

  test("C3: removing the kind stops the worker and returns the ask to the poll answerer", async () => {
    const r = rig();
    const one = fileKind(r, KIND);
    expect((await run(worker(r, r.answering(), [KIND]), { kind: KIND })).outcome).toBe("applied");
    expect(r.store.eventsOfKind("ask.call")).toHaveLength(1);
    const two = fileKind(r, KIND, "may I deploy to staging again?");
    const res = await run(worker(r, r.answering(), []), { kind: KIND });
    expect(res.outcome).toBe("none");
    expect(r.store.eventsOfKind("ask.call")).toHaveLength(1);
    expect(r.store.getMessage(two)?.to_addr).toBe("tl:devd");
    expect(r.store.getMessage(two)?.acked_at ?? null).toBeNull();
    r.store.setAskWorkerKinds([]);
    expect(r.store.answerableAsks("tl:devd", 10)).toEqual([two]);
    expect(one).not.toBe(two);
  });

  test("C4: a kind outside the registry is refused at config load", () => {
    const home = tempDir();
    const file = join(home, "config.json");
    writeFileSync(file, JSON.stringify({ claude_model: "m", ask_worker: { kinds: ["nope"] } }));
    expect(loadConfig(file).ok).toBe(false);
    writeFileSync(file, JSON.stringify({ claude_model: "m", ask_worker: { kinds: [KIND] } }));
    const ok = loadConfig(file);
    expect(ok.ok && ok.value.ask_worker?.kinds).toEqual([KIND]);
  });

  test("C5: an answer whose quote is not in the decisions stores nothing", async () => {
    const r = rig();
    const id = fileKind(r, KIND);
    const bad = fakeOnce(async () => ({ raw: { action: "answer", quote: "made up", text: "x" } }));
    const res = await run(worker(r, bad, [KIND]), { kind: KIND, ask: id });
    expect(res.outcome).toBe("skipped");
    expect(r.store.hasReplyRow(id)).toBe(false);
    expect(r.store.getMessage(id)?.applied_at ?? null).toBeNull();
    expect(r.store.getMessage(id)?.to_addr).toBe("tl:devd");
  });
});

describe("the scope-extension switch: lease expiry, held rollback and poll dispatch", () => {
  const KIND = "scope-extension";
  const fileKind = (r: ReturnType<typeof rig>, text = "may I deploy to staging?") => {
    liveSender(r.store, "eng:A-1");
    return r.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "eng:A-1",
      to: "tl:devd",
      text,
      ask_kind: KIND,
    });
  };
  const listed = (r: ReturnType<typeof rig>, once: Once, kinds: string[]) => ({
    ...r.deps(once),
    listedKinds: kinds,
  });

  test("C2: after an escalation and the lease end, the ask gets no second call", async () => {
    const r = rig();
    const id = fileKind(r);
    const esc = fakeOnce(async () => ({ raw: { action: "escalate", quote: "", text: "" } }));
    expect((await run(listed(r, esc, [KIND]), { kind: KIND, ask: id })).outcome).toBe("skipped");
    expect(r.calls()).toHaveLength(1);
    r.clock.advance(LEASE + 1);
    expect((await run(listed(r, r.answering(), [KIND]), { kind: KIND, ask: id })).outcome).toBe(
      "none",
    );
    expect(r.prompts).toHaveLength(0);
    expect(r.calls()).toHaveLength(1);
    expect(r.store.hasReplyRow(id)).toBe(false);
    expect(r.store.getMessage(id)?.to_addr).toBe("tl:devd");
  });

  test("C5: after a quote outside the decisions and the lease end, the ask gets no second call", async () => {
    const r = rig();
    const id = fileKind(r);
    const bad = fakeOnce(async () => ({ raw: { action: "answer", quote: "made up", text: "x" } }));
    expect((await run(listed(r, bad, [KIND]), { kind: KIND, ask: id })).outcome).toBe("skipped");
    r.clock.advance(LEASE + 1);
    expect((await run(listed(r, r.answering(), [KIND]), { kind: KIND, ask: id })).outcome).toBe(
      "none",
    );
    expect(r.prompts).toHaveLength(0);
    expect(r.calls()).toHaveLength(1);
    expect(r.store.hasReplyRow(id)).toBe(false);
  });

  test("C3: a kind removed while the model response is held stores no reply", async () => {
    const r = rig();
    const one = fileKind(r);
    expect((await run(listed(r, r.answering(), [KIND]), { kind: KIND })).outcome).toBe("applied");
    const two = fileKind(r, "may I deploy to staging again?");
    let kinds = [KIND];
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered: () => void = () => {};
    const inside = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const once = fakeOnce(async () => {
      entered();
      await held;
      return { raw: ANSWER };
    });
    const running = run(
      { ...listed(r, once, [KIND]), kindsNow: () => kinds },
      { kind: KIND, ask: two },
    );
    await inside;
    kinds = [];
    release();
    expect((await running).outcome).toBe("skipped");
    expect(r.store.hasReplyRow(two)).toBe(false);
    expect(r.store.getMessage(two)?.applied_at ?? null).toBeNull();
    expect(r.store.getMessage(two)?.to_addr).toBe("tl:devd");
    const three = fileKind(r, "may I deploy to staging a third time?");
    const calls = r.calls().length;
    expect((await run(listed(r, r.answering(), []), { kind: KIND })).outcome).toBe("none");
    expect(r.calls()).toHaveLength(calls);
    r.store.setAskWorkerKinds([]);
    expect(r.store.answerableAsks("tl:devd", 10)).toEqual([two, three]);
    expect(one).not.toBe(two);
  });

  test("C6: the poll dispatches a listed kind to the worker and an empty list none", async () => {
    const poll = await import("../../../src/cli/poll.ts");
    expect(poll.dispatchAskWorker).toBeDefined();
    const r = rig();
    const id = fileKind(r);
    const base = (kinds: string[]) => {
      writeFileSync(
        join(r.home, "config.json"),
        JSON.stringify({ claude_model: "m", answerer: { model: "m" }, ask_worker: { kinds } }),
      );
      const loaded = loadConfig(join(r.home, "config.json"));
      if (!loaded.ok) throw new Error("config");
      return loaded.value;
    };
    const cli = (): CliDeps => ({
      clock: r.clock,
      env: { DEVD_HOME: r.home, HOME: r.home },
      cwd: r.home,
      out: () => {},
      err: () => {},
      which: () => null,
      tracker: () => {
        throw new Error("not used");
      },
      reviewer: () => {
        throw new Error("not used");
      },
      verifyResults: storedVerifyResults,
      runner: () => new StubRunner(),
      git: () => NO_GIT,
      codeHost: () => {
        throw new Error("not used");
      },
      readStdin: async () => "",
    });
    const life = { store: r.store, runner: { once: r.answering() } };
    await poll.dispatchAskWorker(cli(), base([]), life);
    expect(r.calls()).toHaveLength(0);
    expect(r.store.getMessage(id)?.applied_at ?? null).toBeNull();
    await poll.dispatchAskWorker(cli(), base([KIND]), life);
    expect(r.calls()).toHaveLength(1);
    expect(r.store.getMessage(id)?.applied_at).not.toBeNull();
    expect(r.store.eventsOfKind("answerer.batch")).toHaveLength(0);
  });
});
