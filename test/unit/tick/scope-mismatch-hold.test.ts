import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { err } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { Caller } from "../../../src/messages/address.ts";
import { clearScopeHold } from "../../../src/tick/scope.ts";
import type { TrackerError } from "../../../src/trackers/tracker.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { cardBranch } from "../../helpers/card-worktree.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { seedSpecState } from "../../helpers/spec-pass.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";
import { forbidWideTickReads } from "../../helpers/wide-reads.ts";

forbidWideTickReads();

const NOW = 1_800_000_000_000;
const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];

/** A fake tracker that records each card it is asked to read. */
class CountingTracker extends FakeTracker {
  readonly asked: string[] = [];
  failComment = false;
  failCard = false;
  constructor() {
    super(STATES);
  }
  override async comment(...args: Parameters<FakeTracker["comment"]>) {
    if (this.failComment) return err(DOWN);
    return await super.comment(...args);
  }
  override card(...args: Parameters<FakeTracker["card"]>) {
    this.asked.push(args[0]);
    if (this.failCard) return Promise.resolve(err(DOWN));
    return super.card(...args);
  }
}

const CALLER: Caller & { sessionId: null } = {
  from: "x",
  owned: [],
  kind: "owner",
  sessionId: null,
};
const DOWN: TrackerError = { kind: "request-failed", detail: "down" };

type Kind = "gone" | "blocked";

/** One blocked card at the cap, with a card text and the changed paths of its branch. */
async function world(opts: {
  rounds: number;
  before: "fail";
  description: string;
  paths?: string[];
}) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "claude-opus-5-5",
      machines: { hq: { slots: 4 } },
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
      projects: { reads: { repo: "/r/a", connection: "c" } },
    }),
  );
  const clock = new FakeClock(NOW);
  const dbPath = join(home, ".devd", "devd.db");
  const db = <T>(body: (s: Store) => T): T => {
    const s = Store.open(dbPath, clock);
    if (!s.ok) throw new Error(s.error.kind);
    try {
      return body(s.value);
    } finally {
      s.value.close();
    }
  };
  const tracker = new CountingTracker();
  const { factory } = fakeFactory({ c: tracker });
  const rows: Record<string, unknown>[] = [];
  const seed = (s: Store, card: string, id: string) => {
    s.saveCardText({
      card_id: LinearId.parse(card),
      connection: "c",
      title: "t",
      description: opts.description,
      saved_at: NOW,
    });
    s.addSpecReview({
      card_id: card,
      round: 1,
      verdict: "PASS",
      reply: "",
      draft_sha256: createHash("sha256").update(opts.description).digest("hex"),
      draft: opts.description,
    });
    seedSpecState(s, card, "PASS", opts.description);
    for (let r = 1; r <= opts.rounds; r++)
      s.recordReviewVerdict({
        card_id: card,
        base_commit: "b",
        head_tree: `t${r}`,
        round: r,
        verdict: "FAIL",
        findings: "[]",
      });
    s.appendEvent("review.call", {
      card,
      outcome: "FAIL",
      ...(opts.paths === undefined ? {} : { paths: opts.paths }),
    });
    s.appendEvent("card.blocked", { card, session: id, reason: "cap" });
  };
  const add = (card: string, n: number, attention: Kind) => {
    const id = `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    db((s) => {
      s.insertSession({
        session_id: id,
        name: `eng:${card}`,
        role: "engineer",
        card_id: card,
        project: "reads",
        machine: "hq",
        runtime: "fake",
        handle: id,
        cwd: home,
        status: "running",
        started_at: 1_000,
      });
      s.recordSessionExit(id, null);
      s.upsertTrackerCard({
        connection: "c",
        linear_id: LinearId.parse(card),
        title: "t",
        state_id: "s-progress",
        state_name: "In Progress",
        url: "",
        refreshed_at: NOW,
      });
      seed(s, card, id);
    });
    rows.push({
      project: "reads",
      card_id: card,
      machine: "hq",
      attention,
      unread_count: 0,
      exit_reason: null,
      blocked_reason: attention === "blocked" ? "cap" : null,
    });
    return id;
  };
  const ids = new Map<string, string>();
  tracker.put("B-1", "In Progress", "t", opts.description);
  ids.set("B-1", add("B-1", 101, "blocked"));
  const runner = new StubRunner();
  const raised: string[] = [];
  const told: string[] = [];
  const failTell = { on: false };
  const reply = { exitCode: 0, stdout: "", stderr: "" };
  const branch = cardBranch("B-1", opts.paths ?? []);
  const deps: CliDeps = {
    clock,
    env: { HOME: home, K: "key" },
    cwd: branch.cwd,
    readChange: branch.readChange,
    out: () => {},
    err: () => {},
    which: () => null,
    tracker: factory,
    reviewer: () => {
      throw new Error("no reviewer");
    },
    verifyResults: storedVerifyResults,
    runner: () => runner,
    git: gitRunner,
    codeHost: () => {
      throw new Error("no code host");
    },
    readStdin: async () => "",
    tick: {
      seams: {
        scan: async () => ({ exitCode: 0, stdout: JSON.stringify({ rows }), stderr: "" }),
        raiseCap: async (card: string) => {
          raised.push(card);
          const ok = db((s) => s.raiseReviewCap(card));
          return ok ? reply : { exitCode: 3, stdout: "", stderr: "review-cap-limit" };
        },
        spawn: async () => reply,
        worker: {
          live: async () => {
            throw new Error("no worker");
          },
          stopUnit: async () => {
            throw new Error("no worker");
          },
        },
        tell: async (argv: readonly string[]) => {
          told.push(argv.join("\n"));
          return failTell.on ? { exitCode: 1, stdout: "", stderr: "down" } : reply;
        },
      },
    },
  };
  return {
    tracker,
    deps,
    home,
    db,
    clock,
    raised,
    told,
    failTell,
    runner,
    ids,
    acts: () => db((s) => s.eventsOfKind("tick.act").map((e) => e.data.action)),
    pass: async () => {
      await main(["tick"], deps);
      clock.advance(120_000);
    },
  };
}

const card = (scope: string) => `## Decided\n\nD1 | scope: ${scope} | topic: t | reason: r\n`;
const at = (w: Awaited<ReturnType<typeof world>>) => w.tracker.comments.map((c) => c.body);

test("a path no Decided scope names holds the cap and writes one comment", async () => {
  const w = await world({
    rounds: 9,
    before: "fail",
    description: card("src/a.ts"),
    paths: ["src/b.ts"],
  });
  await w.pass();
  expect(w.raised).toEqual([]);
  expect(w.runner.resumes).toEqual([]);
  expect(at(w)).toHaveLength(1);
  expect(at(w)[0]).toContain("src/b.ts");
});

test("a second pass in the same state writes no second comment", async () => {
  const w = await world({
    rounds: 9,
    before: "fail",
    description: card("src/a.ts"),
    paths: ["src/b.ts"],
  });
  await w.pass();
  await w.pass();
  expect(at(w)).toHaveLength(1);
  expect(w.raised).toEqual([]);
});

test("a card edit alone does not clear the hold; a spec PASS of the new text does", async () => {
  const w = await world({
    rounds: 9,
    before: "fail",
    description: card("src/a.ts"),
    paths: ["src/b.ts"],
  });
  await w.pass();
  const edited = `${card("src/a.ts")}D2 | scope: src/b.ts | topic: t | reason: r\n`;
  w.tracker.descriptions.set("B-1", edited);
  await w.pass();
  expect(w.raised).toEqual([]);
  expect(w.runner.resumes).toEqual([]);
  w.db((s) =>
    s.saveCardText({
      card_id: LinearId.parse("B-1"),
      connection: "c",
      title: "t",
      description: edited,
      saved_at: NOW,
    }),
  );
  w.db((s) => {
    s.addSpecReview({
      card_id: "B-1",
      round: 2,
      verdict: "PASS",
      reply: "",
      draft_sha256: createHash("sha256").update(edited).digest("hex"),
      draft: edited,
    });
    seedSpecState(s, "B-1", "PASS", edited);
  });
  await w.pass();
  expect(w.raised).toEqual(["B-1"]);
  expect(w.runner.resumes).toHaveLength(1);
});

test("scope any does not clear a mismatch", async () => {
  const w = await world({
    rounds: 9,
    before: "fail",
    description: card("any"),
    paths: ["src/b.ts"],
  });
  await w.pass();
  expect(w.raised).toEqual([]);
  expect(at(w)).toHaveLength(1);
});

test("a branch whose paths all match a Decided scope is raised as before", async () => {
  const w = await world({
    rounds: 9,
    before: "fail",
    description: card("src/"),
    paths: ["src/b.ts"],
  });
  await w.pass();
  expect(w.raised).toEqual(["B-1"]);
  expect(w.runner.resumes).toHaveLength(1);
  expect(at(w)).toEqual([]);
});

test("devd review raise-cap exits 3 and names the path for a mismatch card", async () => {
  const w = await world({
    rounds: 9,
    before: "fail",
    description: card("src/a.ts"),
    paths: ["src/b.ts"],
  });
  let err = "";
  const deps = {
    ...w.deps,
    err: (t: string) => {
      err += t;
    },
  };
  expect(await main(["review", "raise-cap", "B-1"], deps)).toBe(3);
  expect(err).toContain("src/b.ts");
  expect(w.db((s) => s.eventsOfKind("review.cap-raised"))).toHaveLength(0);
});

test("devd review raise-cap raises the cap for a card with no mismatch", async () => {
  const w = await world({
    rounds: 9,
    before: "fail",
    description: card("src/b.ts"),
    paths: ["src/b.ts"],
  });
  expect(await main(["review", "raise-cap", "B-1"], w.deps)).toBe(0);
  expect(w.db((s) => s.eventsOfKind("review.cap-raised"))).toHaveLength(1);
});

test("a card text that cannot be read holds the cap without a comment", async () => {
  const w = await world({
    rounds: 9,
    before: "fail",
    description: card("src/"),
    paths: ["src/b.ts"],
  });
  w.tracker.descriptions.delete("B-1");
  w.tracker.failCard = true;
  await w.pass();
  expect(w.raised).toEqual([]);
  expect(w.runner.resumes).toEqual([]);
  expect(at(w)).toEqual([]);
});

test("a failed comment is tried again on the next pass", async () => {
  const w = await world({
    rounds: 9,
    before: "fail",
    description: card("src/a.ts"),
    paths: ["src/b.ts"],
  });
  w.tracker.failComment = true;
  await w.pass();
  expect(at(w)).toEqual([]);
  w.tracker.failComment = false;
  await w.pass();
  await w.pass();
  expect(at(w)).toHaveLength(1);
  expect(w.raised).toEqual([]);
});

test("a cleared hold does not come back after a later card edit", async () => {
  const w = await world({
    rounds: 9,
    before: "fail",
    description: card("src/a.ts"),
    paths: ["src/b.ts"],
  });
  await w.pass();
  expect(w.raised).toEqual([]);
  const edited = `${card("src/a.ts")}D2 | scope: src/b.ts | topic: t | reason: r\n`;
  w.tracker.descriptions.set("B-1", edited);
  w.db((s) => {
    s.addSpecReview({
      card_id: "B-1",
      round: 2,
      verdict: "PASS",
      reply: "",
      draft_sha256: createHash("sha256").update(edited).digest("hex"),
      draft: edited,
    });
    seedSpecState(s, "B-1", "PASS", edited);
  });
  await w.pass();
  expect(w.raised).toEqual(["B-1"]);
  const edited2 = `${edited}D3 | scope: any | topic: t | reason: r\n`;
  const { scopeMismatch } = await import("../../../src/tick/rules.ts");
  const dbPath = join(w.home, ".devd", "devd.db");
  const opened = Store.open(dbPath, w.clock);
  if (!opened.ok) throw new Error("store");
  try {
    const held = await scopeMismatch(opened.value, "B-1", async () => edited2);
    expect(held).toEqual([]);
  } finally {
    opened.value.close();
  }
});

test("paths unknown with an active hold keeps the hold before a spec PASS", async () => {
  const w = await world({
    rounds: 9,
    before: "fail",
    description: card("src/a.ts"),
    paths: ["src/b.ts"],
  });
  await w.pass();
  const text = `${card("src/a.ts")}\nA new line of content.\n`;
  const mod = await import("../../../src/tick/scope.ts").catch(() => null);
  expect(mod?.scopeOf).toBeDefined();
  const opened = Store.open(join(w.home, ".devd", "devd.db"), w.clock);
  if (!opened.ok) throw new Error("store");
  try {
    expect(mod?.scopeOf(opened.value, "B-1", null, text)).toEqual(["src/b.ts"]);
  } finally {
    opened.value.close();
  }
});

test("the HQ raiseCap op refuses a mismatch and raises the cap without one", async () => {
  const w = await world({
    rounds: 9,
    before: "fail",
    description: card("src/a.ts"),
    paths: ["src/b.ts"],
  });
  const mod = await import("../../../src/cli/hq-ops.ts");
  const run = (text: string) =>
    w.db((s) => {
      try {
        return mod.HQ_OPS.raiseCap?.run(s, { card: "B-1", text, paths: ["src/b.ts"] }, CALLER, {});
      } catch {
        return null;
      }
    });
  expect(run(card("src/a.ts"))).toMatchObject({ applied: 0, scope: ["src/b.ts"] });
  const bare = w.db((s) =>
    mod.HQ_OPS.raiseCap?.run(s, { card: "B-1", paths: ["src/b.ts"] }, CALLER, {}),
  );
  expect(bare).toMatchObject({ applied: 0, scope: ["src/b.ts"] });
  expect(w.db((s) => s.eventsOfKind("review.cap-raised"))).toHaveLength(0);
  const reviewed = card("src/b.ts");
  w.db((s) => {
    s.addSpecReview({
      card_id: "B-1",
      round: 2,
      verdict: "PASS",
      reply: "",
      draft_sha256: createHash("sha256").update(reviewed).digest("hex"),
      draft: reviewed,
    });
    seedSpecState(s, "B-1", "PASS", reviewed);
  });
  expect(run(reviewed)).toMatchObject({ applied: 3 });
});

test("the HQ op raises the cap with no text when the logged path list is empty", async () => {
  const w = await world({ rounds: 9, before: "fail", description: card("src/a.ts"), paths: [] });
  const mod = await import("../../../src/cli/hq-ops.ts");
  const res = w.db((s) => mod.HQ_OPS.raiseCap?.run(s, { card: "B-1", paths: [] }, CALLER, {}));
  expect(res).toMatchObject({ applied: 3 });
});

test("the HQ op refuses as unread when the caller sent no branch diff", async () => {
  const w = await world({
    rounds: 9,
    before: "fail",
    description: card("src/b.ts"),
    paths: ["src/b.ts"],
  });
  const mod = await import("../../../src/cli/hq-ops.ts");
  const res = w.db((s) =>
    mod.HQ_OPS.raiseCap?.run(s, { card: "B-1", text: card("src/b.ts") }, CALLER, {}),
  );
  expect(res).toMatchObject({ applied: 0, unread: true });
  expect(w.db((s) => s.eventsOfKind("review.cap-raised"))).toHaveLength(0);
});

test("a manual raise after a spec PASS clears the hold for a later edit", async () => {
  const w = await world({
    rounds: 9,
    before: "fail",
    description: card("src/a.ts"),
    paths: ["src/b.ts"],
  });
  await w.pass();
  const edited = `${card("src/a.ts")}D2 | scope: src/b.ts | topic: t | reason: r\n`;
  w.tracker.descriptions.set("B-1", edited);
  w.db((s) => {
    s.addSpecReview({
      card_id: "B-1",
      round: 2,
      verdict: "PASS",
      reply: "",
      draft_sha256: createHash("sha256").update(edited).digest("hex"),
      draft: edited,
    });
    seedSpecState(s, "B-1", "PASS", edited);
  });
  expect(await main(["review", "raise-cap", "B-1"], w.deps)).toBe(0);
  w.tracker.descriptions.set("B-1", `${edited}D3 | scope: any | topic: t | reason: r\n`);
  expect(await main(["review", "raise-cap", "B-1"], w.deps)).toBe(0);
});

test("an empty logged path list raises the cap even when the card text cannot be read", async () => {
  const w = await world({ rounds: 9, before: "fail", description: card("src/a.ts"), paths: [] });
  w.tracker.failCard = true;
  const mod = await import("../../../src/tick/rules.ts");
  expect(mod.scopeMismatch).toBeDefined();
  expect(await main(["review", "raise-cap", "B-1"], w.deps)).toBe(0);
  expect(w.db((s) => s.eventsOfKind("review.cap-raised"))).toHaveLength(1);
});

test("raise-cap exits 3 and names the path after a scope edit with no spec PASS", async () => {
  const w = await world({
    rounds: 9,
    before: "fail",
    description: card("src/a.ts"),
    paths: ["src/b.ts"],
  });
  await w.pass();
  w.tracker.descriptions.set(
    "B-1",
    `${card("src/a.ts")}D2 | scope: src/b.ts | topic: t | reason: r\n`,
  );
  let out = "";
  const deps = {
    ...w.deps,
    err: (t: string) => {
      out += t;
    },
  };
  expect(await main(["review", "raise-cap", "B-1"], deps)).toBe(3);
  expect(out).toContain("src/b.ts");
});

test("an unknown-path hold clears once a spec PASS covers the card text", async () => {
  const w = await world({
    rounds: 9,
    before: "fail",
    description: card("src/a.ts"),
    paths: ["src/b.ts"],
  });
  await w.pass();
  const mod = await import("../../../src/tick/scope.ts").catch(() => null);
  expect(mod?.scopeOf).toBeDefined();
  const text = `${card("src/a.ts")}\nA new line of content.\n`;
  const opened = Store.open(join(w.home, ".devd", "devd.db"), w.clock);
  if (!opened.ok) throw new Error("store");
  try {
    expect(mod?.scopeOf(opened.value, "B-1", null, text)).toEqual(["src/b.ts"]);
    opened.value.addSpecReview({
      card_id: "B-1",
      round: 2,
      verdict: "PASS",
      reply: "",
      draft_sha256: createHash("sha256").update(text).digest("hex"),
      draft: text,
    });
    seedSpecState(opened.value, "B-1", "PASS", text);
    expect(mod?.scopeOf(opened.value, "B-1", null, text)).toEqual([]);
  } finally {
    opened.value.close();
  }
});

test("paths from an earlier review stay when a later review omits them", async () => {
  const w = await world({
    rounds: 9,
    before: "fail",
    description: card("src/a.ts"),
    paths: ["src/b.ts"],
  });
  w.db((s) => s.appendEvent("review.call", { card: "B-1", outcome: "FAIL", paths: ["src/a.ts"] }));
  await w.pass();
  expect(w.raised).toEqual([]);
  expect(at(w)[0]).toContain("src/b.ts");
});

test("a card with zero declared scope entries makes no comparison", async () => {
  const w = await world({
    rounds: 9,
    before: "fail",
    description: "## Goal\n\nno decided section\n",
    paths: ["src/b.ts"],
  });
  await w.pass();
  expect(w.raised).toEqual(["B-1"]);
  expect(w.runner.resumes).toHaveLength(1);
  expect(at(w)).toEqual([]);
});

test("a legacy card, scope any and no logged path through the manual raise-cap", async () => {
  const legacy = await world({
    rounds: 9,
    before: "fail",
    description: "no decided\n",
    paths: ["src/b.ts"],
  });
  expect(await main(["review", "raise-cap", "B-1"], legacy.deps)).toBe(0);
  const any = await world({
    rounds: 9,
    before: "fail",
    description: card("any"),
    paths: ["src/b.ts"],
  });
  expect(await main(["review", "raise-cap", "B-1"], any.deps)).toBe(3);
  const none = await world({ rounds: 9, before: "fail", description: card("src/a.ts") });
  expect(await main(["review", "raise-cap", "B-1"], none.deps)).toBe(0);
  const mod = await import("../../../src/tick/rules.ts");
  const opened = Store.open(join(legacy.home, ".devd", "devd.db"), legacy.clock);
  if (!opened.ok) throw new Error("store");
  try {
    expect(await mod.scopeMismatch(opened.value, "B-1", async () => "no decided\n")).toEqual([]);
  } finally {
    opened.value.close();
  }
});

test("removing every Decided entry before a spec PASS does not clear a mismatch", async () => {
  const w = await world({
    rounds: 9,
    before: "fail",
    description: card("src/a.ts"),
    paths: ["src/b.ts"],
  });
  w.tracker.descriptions.set("B-1", "no decided now\n");
  await w.pass();
  expect(w.raised).toEqual([]);
  expect(at(w)[0]).toContain("src/b.ts");
});

const NEXT = "edit the card text, pass the spec review, then raise the cap";
const holdTell = (paths: string) =>
  `tell\ntl:reads\nB-1 is held: the branch changes ${paths}, which no Decided scope names. Next step: ${NEXT}.`;

test("a scope hold tells the parent once, with the card, the path and the next step", async () => {
  const w = await world({
    rounds: 9,
    before: "fail",
    description: card("src/a.ts"),
    paths: ["src/b.ts"],
  });
  await w.pass();
  expect(w.told).toEqual([holdTell("src/b.ts")]);
  expect(at(w)).toHaveLength(1);
  await w.pass();
  expect(w.told).toEqual([holdTell("src/b.ts")]);
  expect(at(w)).toHaveLength(1);
});

test("a new hold after a clear sends one new tell", async () => {
  const w = await world({
    rounds: 9,
    before: "fail",
    description: card("src/a.ts"),
    paths: ["src/b.ts"],
  });
  await w.pass();
  w.db((s) => clearScopeHold(s, "B-1"));
  w.db((s) => s.appendEvent("review.call", { card: "B-1", outcome: "FAIL", paths: ["src/c.ts"] }));
  await w.pass();
  await w.pass();
  expect(w.told).toEqual([holdTell("src/b.ts"), holdTell("src/b.ts, src/c.ts")]);
});

test("a failed tell is retried without a second comment", async () => {
  const w = await world({
    rounds: 9,
    before: "fail",
    description: card("src/a.ts"),
    paths: ["src/b.ts"],
  });
  w.failTell.on = true;
  await w.pass();
  w.failTell.on = false;
  await w.pass();
  await w.pass();
  expect(w.told).toEqual([holdTell("src/b.ts"), holdTell("src/b.ts")]);
  expect(at(w)).toHaveLength(1);
});

test("a hold with only a comment marker still gets its tell", async () => {
  const w = await world({
    rounds: 9,
    before: "fail",
    description: card("src/a.ts"),
    paths: ["src/b.ts"],
  });
  w.db((s) => {
    for (const stage of ["scope-hold", "scope-told"])
      s.appendEvent("tick.deferral", {
        card: "B-1",
        stage,
        error: stage,
        paths: ["src/b.ts"],
      });
  });
  await w.pass();
  await w.pass();
  expect(w.told).toEqual([holdTell("src/b.ts")]);
  expect(at(w)).toEqual([]);
});
