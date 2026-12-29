/** A blocked row whose block has an open ask to the TL raises no `blocked` flag. */
import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import type { SessionRunner } from "../../../src/sessions/runner.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ID = "00000000-0000-4000-8000-0000000000c1";
const OTHER = "00000000-0000-4000-8000-0000000000c2";
const START = 1_800_000_000_000;
const T = (n: number) => START + n;

/** Counts resumes; the tick rules call nothing else of the runner here. */
class ResumeRunner implements SessionRunner {
  resumes = 0;
  async resume() {
    this.resumes++;
    return ok(undefined);
  }
  pane = async (): Promise<never> => {
    throw new Error("unexpected call");
  };
  activity = this.pane;
  start = this.pane;
  stop = this.pane;
  status = this.pane;
  usage = this.pane;
  buckets = this.pane;
  idle = this.pane;
  machineSessions = this.pane;
  outsideWork = this.pane;
  detach = this.pane;
  once = this.pane;
  sendKeys = this.pane;
}

type Op = "none" | "other" | "cap" | "rebase";

function world(startedAt = START) {
  const clock = new FakeClock(START);
  const opened = Store.open(join(tempDir(), "d.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  insertOpen(store, {
    session_id: ID,
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p",
    machine: "hq",
    runtime: "fake",
    handle: "h",
    cwd: tempDir(),
    status: "running",
    started_at: startedAt,
  });
  store.recordSessionExit(ID, null);
  const at = (n: number) => {
    const d = T(n) - clock.now();
    if (d > 0) clock.advance(d);
  };
  const block = (n: number, session = ID, op: Op = "none") => {
    at(n - 1);
    if (op === "other") store.appendEvent("review.call", { card: "A-1", outcome: "fail" });
    if (op === "cap") store.appendEvent("review.refused", { card: "A-1", reason: "cap-reached" });
    if (op === "rebase")
      store.appendEvent("ship.call", {
        card: "A-1",
        outcome: "refused",
        reason: "rebase-conflict: x",
      });
    at(n);
    store.appendEvent("card.blocked", { card: "A-1", session, reason: "why" });
  };
  const ask = (n: number, from = ID, to = "tl:p") => {
    at(n);
    return store.addMessage({ kind: "session-ask", type: "ask", from, to, text: "q" });
  };
  const answer = (n: number, from = "tl:p", to = ID) => {
    at(n);
    store.addMessage({ kind: "session-tell", type: "message", from, to, text: "a" });
  };
  const raised: string[] = [];
  const runner = new ResumeRunner();
  const path = join(tempDir(), "config.json");
  writeFileSync(path, JSON.stringify({ projects: { p: { repo: "/r/o/p" } } }));
  const loaded = loadConfig(path);
  if (!loaded.ok) throw new Error("config");
  const life: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    machines: { hq: { slots: 4 } },
    clock,
    lockDir: join(tempDir(), "locks"),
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
      scan: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({
          rows: [{ card_id: "A-1", machine: "hq", attention: "blocked", blocked_reason: "why" }],
        }),
        stderr: "",
      }),
      raiseCap: async () => {
        raised.push("raise");
        return { exitCode: 0, stdout: "", stderr: "" };
      },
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
  const run = async () => {
    const rules = await import("../../../src/tick/rules.ts");
    await rules.produceRules("p", ctx);
    return {
      flags: store.eventsOfKind("tick.flag").filter((e) => String(e.data.text).includes("blocked")),
      resumes: runner.resumes,
      raised,
      errors: store.eventsOfKind("tick.error").map((e) => e.data),
    };
  };
  return { store, block, ask, answer, run, at };
}

const ops: readonly Op[] = ["none", "other"];

describe.each(ops)("blocked row, operation %s", (op) => {
  test("an open ask from the session or eng:<card> in the window gives no flag", async () => {
    for (const from of [ID, "eng:A-1"]) {
      const w = world();
      w.ask(5, from);
      w.block(6, ID, op);
      expect((await w.run()).flags).toHaveLength(0);
    }
  });

  test("an ask at exactly the session start, or the previous block, counts", async () => {
    const first = world();
    first.ask(0);
    first.block(6, ID, op);
    expect((await first.run()).flags).toHaveLength(0);
    const later = world();
    later.block(10);
    later.ask(10);
    later.block(20, ID, op);
    expect((await later.run()).flags).toHaveLength(0);
  });

  test("an ask between two blocks counts; one before the first block does not", async () => {
    const between = world();
    between.block(10);
    between.ask(15);
    between.block(20, ID, op);
    expect((await between.run()).flags).toHaveLength(0);
    const before = world();
    before.ask(5);
    before.block(10);
    before.block(20, ID, op);
    expect((await before.run()).flags).toHaveLength(1);
  });

  test("a block of another session does not move the window", async () => {
    const w = world();
    w.ask(5);
    w.block(10, OTHER);
    w.block(20, ID, op);
    expect((await w.run()).flags).toHaveLength(0);
  });

  test("no ask, an answered ask, or the TL's reply gives one flag", async () => {
    const none = world();
    none.block(6, ID, op);
    expect((await none.run()).flags).toHaveLength(1);
    const answered = world();
    answered.ask(5);
    answered.answer(5);
    answered.block(6, ID, op);
    expect((await answered.run()).flags).toHaveLength(1);
    const after = world();
    after.ask(5);
    after.block(6, ID, op);
    after.answer(7);
    expect((await after.run()).flags).toHaveLength(1);
  });

  test("asks that do not match give one flag", async () => {
    const w = world();
    w.ask(5, OTHER, "tl:p");
    w.ask(5, ID, "owner");
    w.ask(5, ID, "tl:q");
    w.block(6, ID, op);
    expect((await w.run()).flags).toHaveLength(1);
    const old = world();
    old.ask(1);
    old.block(10);
    old.block(20, ID, op);
    expect((await old.run()).flags).toHaveLength(1);
    const prev = world(T(10));
    prev.ask(5, "eng:A-1");
    prev.block(20, ID, op);
    expect((await prev.run()).flags).toHaveLength(1);
  });

  test("any matching ask counts among others", async () => {
    const w = world();
    w.ask(2, ID, "owner");
    w.ask(3);
    w.block(10);
    w.ask(11, ID, "owner");
    w.ask(12, ID, "tl:p");
    w.block(20, ID, op);
    // The ask of 3 is before the previous block; the one of 12 is a match.
    expect((await w.run()).flags).toHaveLength(0);
  });
});

describe("cap and rebase blocks", () => {
  test("a cap block with an open ask still raises the cap and resumes", async () => {
    const w = world();
    w.ask(5);
    w.block(6, ID, "cap");
    const r = await w.run();
    expect(r.errors).toEqual([]);
    expect(r.raised).toEqual(["raise"]);
    expect(r.resumes).toBe(1);
  });

  test("a rebase block with an open ask still gets its first resume", async () => {
    const w = world();
    w.ask(5);
    w.block(6, ID, "rebase");
    const r = await w.run();
    expect(r.resumes).toBe(1);
    expect(r.flags).toHaveLength(0);
  });

  test("after the one auto-resume, an open ask gives no flag; otherwise one", async () => {
    const make = () => {
      const w = world();
      w.store.recordAutoResume(ID, "rebase");
      return w;
    };
    const open = make();
    open.ask(5);
    open.block(6, ID, "rebase");
    expect((await open.run()).flags).toHaveLength(0);
    const none = make();
    none.block(6, ID, "rebase");
    expect((await none.run()).flags).toHaveLength(1);
    const answered = make();
    answered.ask(5);
    answered.answer(5);
    answered.block(6, ID, "rebase");
    expect((await answered.run()).flags).toHaveLength(1);
    const old = make();
    old.ask(1);
    old.block(10);
    old.block(20, ID, "rebase");
    expect((await old.run()).flags).toHaveLength(1);
  });
});

/** The sentences that name an open ask and `devd resume` without a refusal of the resume. */
const resumeForOpenAsk = (doc: string): string[] =>
  doc
    .split(/(?<=[.;])\s/)
    .filter((x) => x.includes("open ask") && x.includes("devd resume"))
    .filter((x) => !/never|do not|no resume/i.test(x));

describe("role text", () => {
  test("the open-ask check rejects a sentence that resumes for an open ask", () => {
    expect(resumeForOpenAsk("With an open ask, run `devd resume eng:A --message x`.")).toHaveLength(
      1,
    );
    expect(resumeForOpenAsk("With an open ask, do not run `devd resume`.")).toEqual([]);
  });

  const read = (f: string) => {
    try {
      return readFileSync(join(REPO_ROOT, "roles", f), "utf8");
    } catch {
      return "";
    }
  };
  test("the TL texts name devd answer and the current-block rule", () => {
    for (const f of ["tl.md", "tl-scan.md"]) {
      const s = read(f);
      expect(s).toContain("devd answer");
      expect(s).toContain("an open ask for its current block");
      expect(resumeForOpenAsk(s)).toEqual([]);
    }
  });
  test("the Engineer texts name stuck, ask --reply-to and tell", () => {
    for (const f of ["engineer.md", "autonomy.md"]) {
      const s = read(f);
      expect(s).toContain("devd stuck");
      expect(s).toMatch(/devd ask [^\n]*--reply-to/);
      expect(s).toContain("devd tell");
    }
    expect(read("engineer.md")).not.toContain(
      'run `devd ask <to> "<question>"`, then end your turn',
    );
  });
});
