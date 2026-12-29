/** A tick pass reaches the registered provider only for a pane that passed the code audit. */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { tickPass } from "../../../src/cli/tick.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { pushOwnerMessages } from "../../../src/poll/owner-push.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import { triageProviders } from "../../../src/tick/triage-providers/index.ts";
import { sendOnly } from "../../helpers/send-only-transport.ts";
import { NO_GIT, StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";
import { ENG, ENG2, say, sayAll, TL, triageWorld } from "../../helpers/triage-world.ts";

describe("a tick pass over a fake pane source", () => {
  test("an eligible pane reaches the provider and wakes the named owner with the reason", async () => {
    const w = triageWorld();
    w.session(TL, "tl");
    w.session(ENG, "engineer", "A-1");
    w.answers.push(
      sayAll(
        { id: TL, state: "working", reason: "" },
        { id: ENG, state: "asking", reason: "needs the TL to pick a name" },
      ),
    );
    await w.settle();
    await w.pass();
    expect(w.prompts).toHaveLength(1);
    expect(w.sent).toHaveLength(1);
    expect(w.sent[0]).toStartWith("tl:p|");
    expect(w.sent[0]).toContain("needs the TL to pick a name");
  });

  test("a still pane with a stored verdict makes zero provider calls and no blocker", async () => {
    const w = triageWorld();
    w.session(ENG, "engineer", "A-1");
    w.answers.push(say("working"));
    await w.settle();
    await w.pass();
    expect(w.prompts).toHaveLength(1);
    // The pane stands still for 10 minutes: the stored verdict is replayed, no stall is found.
    w.clock.advance(10 * 60_000);
    await w.pass();
    expect(w.store.listBlockers().some((b) => b.cause === "audit-stall")).toBe(false);
    expect(w.prompts).toHaveLength(1);
  });

  test("a pane at the cap makes zero calls and logs 'triage cap'", async () => {
    const w = triageWorld({ daily_cap: 1 });
    w.session(ENG, "engineer", "A-1");
    w.session(ENG2, "engineer", "A-2");
    expect(w.store.startTriageBatch([], "2027-01-10", 1)).toBe(true);
    await w.settle();
    await w.pass();
    expect(w.prompts).toHaveLength(0);
    expect(w.sent).toHaveLength(0);
    const reasons = w.store.eventsOfKind("audit.triage-unsure").map((e) => e.data.reason);
    expect(reasons).toEqual(["triage cap", "triage cap"]);
  });
});

const NOW = Date.UTC(2027, 0, 10, 12);
const EM = "00000000-0000-4000-8000-0000000000a1";
const SENTINEL = "synthetic-private-pane-sentinel";
const PANE = `${SENTINEL}\n`;
const IDLE = 2 * 60_000;

class PaneRunner extends StubRunner {
  text = PANE;
  override async pane() {
    return ok(this.text);
  }
}

test("capped EM triage is logged without an owner push while real notices still push", async () => {
  const dir = tempDir();
  const home = join(dir, ".devd");
  mkdirSync(home, { recursive: true });
  const file = join(dir, "synthetic-push.json");
  writeFileSync(file, JSON.stringify({ token: "fake", chat_id: "fake" }));
  const raw = {
    tick: { triage: { provider: "fake", daily_cap: 1 } },
    owner_push: { transport_url: "http://owner.test" },
  };
  writeFileSync(join(home, "config.json"), JSON.stringify(raw));
  const clock = new FakeClock(NOW);
  const path = join(home, "devd.db");
  const open = () => {
    const result = Store.open(path, clock);
    if (!result.ok) throw new Error(result.error.kind);
    return result.value;
  };
  let store = open();
  const runner = new PaneRunner();
  store.insertSession({
    session_id: EM,
    name: "em",
    role: "em",
    card_id: null,
    project: null,
    machine: "hq",
    runtime: "fake",
    handle: "h",
    cwd: dir,
    status: "running",
    started_at: NOW,
  });
  const pushes: string[] = [];
  const push = () =>
    pushOwnerMessages({
      store,
      clock,
      config: Config.parse(raw),
      env: { HOME: dir },
      lockDir: join(home, "locks"),
      warn: (message) => {
        throw new Error(message);
      },
      transport: sendOnly(async ({ text }) => {
        pushes.push(text);
        return ok(pushes.length);
      }),
    });
  const never = () => {
    throw new Error("unexpected external call");
  };
  const deps: CliDeps = {
    clock,
    env: { HOME: dir },
    cwd: dir,
    out: () => {},
    err: () => {},
    which: () => null,
    tracker: never,
    reviewer: never,
    verifyResults: storedVerifyResults,
    runner: () => runner,
    git: () => NO_GIT,
    codeHost: never,
    readStdin: async () => "",
  };
  const life = (): LifecycleDeps => ({
    store,
    clock,
    runner,
    lockDir: join(home, "locks"),
    rolesDir: join(dir, "roles"),
  });
  let calls = 0;
  triageProviders.fake = async () => {
    calls++;
    return JSON.stringify({ verdicts: [{ id: EM, state: "asking", reason: "needs a decision" }] });
  };
  const tick = async () =>
    expect(await tickPass(deps, Config.parse(raw), life(), main)).toEqual({
      kind: "ran",
      failed: false,
    });
  try {
    await push();
    expect(store.startTriageBatch([], "2027-01-10", 1)).toBe(true);
    await tick();
    clock.advance(IDLE);
    for (let n = 0; n < 3; n++) {
      if (n === 2) {
        store.close();
        store = open();
      }
      expect(await tickPass(deps, Config.parse(raw), life(), main)).toEqual({
        kind: "ran",
        failed: false,
      });
      await push();
    }
    expect(calls).toBe(0);
    expect(pushes).toEqual([]);
    const events = store.eventsOfKind("audit.triage-unsure");
    expect(events).toHaveLength(3);
    expect(events[0]?.data).toEqual({
      session: EM,
      role: "em",
      verdict: "unsure",
      reason: "triage cap",
      pane_hash: createHash("sha256").update(PANE).digest("hex"),
    });
    expect(store.auditSent(`triage:${EM}`)).toBeNull();
    expect(store.messagesOf(["owner"])).toEqual([]);
    expect(store.eventsOfKind("owner.push")).toEqual([]);
    clock.advance(24 * 60 * 60_000);
    runner.text = "changed\n";
    await tick();
    // A pending message explains a waiting EM; the EM has read the digest the tick sent.
    const unread = store.pendingMessages(["em", EM]).map((m) => m.id);
    expect(store.ackMessages(unread, ["em"]).ok).toBe(true);
    clock.advance(IDLE);
    await tick();
    await push();
    expect(calls).toBe(1);
    expect(store.auditSent(`triage:${EM}`)?.sentHash).toBe("asking");
    const code = await main(["tell", "owner", "BLOCKED: unrelated triage cap notice"], deps);
    expect(code).toBe(0);
    await push();
    // The triage notice is stored at em, not in the owner's window; only the owner's tell is pushed.
    expect(store.messagesOf(["owner"])).toHaveLength(1);
    expect(
      store.messagesOf(["em"]).some((m) => m.text.includes("triage says asking: needs a decision")),
    ).toBe(true);
    expect(pushes).toHaveLength(1);
    expect(pushes[0]).toContain("unrelated triage cap notice");
    expect(pushes.join(" ")).not.toContain(SENTINEL);
    expect(store.eventsOfKind("owner.push")).toHaveLength(1);
  } finally {
    delete triageProviders.fake;
    store.close();
  }
});

for (const failError of [false, true]) {
  test(`diagnostic write failure isolates sessions when error append ${failError ? "also fails" : "succeeds"}`, async () => {
    const dir = tempDir();
    const home = join(dir, ".devd");
    mkdirSync(home, { recursive: true });
    const raw = { tick: { triage: { provider: "fake" } } };
    writeFileSync(join(home, "config.json"), JSON.stringify(raw));
    const clock = new FakeClock(NOW);
    const opened = Store.open(join(home, "devd.db"), clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    const store = opened.value;
    const tl = "00000000-0000-4000-8000-0000000000b1";
    const rows: [string, "em" | "tl", string][] = [
      [EM, "em", "em"],
      [tl, "tl", "tl:p"],
    ];
    for (const [id, role, name] of rows)
      store.insertSession({
        session_id: id,
        name,
        role,
        card_id: null,
        project: role === "tl" ? "p" : null,
        machine: "hq",
        runtime: "fake",
        handle: "h",
        cwd: dir,
        status: "running",
        started_at: NOW,
      });
    class Runner extends StubRunner {
      override async pane(ref?: { sessionId: string }) {
        return ok(ref?.sessionId === EM ? SENTINEL : "actionable pane");
      }
    }
    const runner = new Runner();
    const never = () => {
      throw new Error("unexpected external call");
    };
    const deps: CliDeps = {
      clock,
      env: { HOME: dir },
      cwd: dir,
      out: () => {},
      err: () => {},
      which: () => null,
      tracker: never,
      reviewer: never,
      verifyResults: storedVerifyResults,
      runner: () => runner,
      git: () => NO_GIT,
      codeHost: never,
      readStdin: async () => "",
      tick: {
        store: (base) =>
          new Proxy(base, {
            get(target, key) {
              if (key === "appendEvent")
                return (kind: string, data: Parameters<Store["appendEvent"]>[1]) => {
                  if (kind === "audit.triage-unsure" || (failError && kind === "tick.error"))
                    throw new Error(`injected ${SENTINEL}`);
                  return target.appendEvent(kind, data);
                };
              return Reflect.get(target, key);
            },
          }),
      },
    };
    const life: LifecycleDeps = {
      store,
      clock,
      runner,
      lockDir: join(home, "locks"),
      rolesDir: join(dir, "roles"),
    };
    triageProviders.fake = async () =>
      JSON.stringify({
        verdicts: [
          { id: EM, state: "unsure", reason: SENTINEL },
          { id: tl, state: "asking", reason: "needs a decision" },
        ],
      });
    try {
      // The first pass sees the panes; the second, 2 minutes later, finds them idle.
      expect(await tickPass({ ...deps, tick: undefined }, Config.parse(raw), life, main)).toEqual({
        kind: "ran",
        failed: false,
      });
      clock.advance(2 * 60_000);
      expect(await tickPass(deps, Config.parse(raw), life, main)).toEqual({
        kind: "ran",
        failed: true,
      });
      const errors = store.eventsOfKind("tick.error");
      expect(errors).toHaveLength(failError ? 0 : 1);
      if (!failError) {
        expect(errors[0]?.data.error).toBe("audit triage unsure diagnostic failed");
        expect(JSON.stringify(errors)).not.toContain(SENTINEL);
      }
      expect(store.eventsOfKind("audit.triage-unsure")).toHaveLength(0);
      expect(
        store
          .messagesOf(["owner"])
          .filter((m) => m.to_addr === "owner" && m.text.includes("audit: triage")),
      ).toHaveLength(0);
      expect(store.messagesOf(["em"]).some((m) => m.text.includes("triage says asking"))).toBe(
        true,
      );
    } finally {
      delete triageProviders.fake;
      store.close();
    }
  });
}
