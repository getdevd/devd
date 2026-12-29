/**
 * The tech lead of a card withdraws an owner need that the card text no longer asks for: the close
 * is a withdrawal, not a yes of the owner. It needs a changed card text with a PASS review newer
 * than the need.
 */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { type Config, loadConfig } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { addOwnerNeed, unmetOwnerNeeds } from "../../../src/core/owner-need.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { buildOwnerDigest } from "../../../src/tick/em-digest.ts";
import { holdOwnerNeeds, type ResumeStep } from "../../../src/tick/owner-need.ts";
import { newTally, recordAct, type TickCtx } from "../../../src/tick/pass.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { seedSpecState } from "../../helpers/spec-pass.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = 1_800_000_000_000;
const KINDS = ["spend", "credential", "decision", "human-action", "deploy"];

/** The reviews are stored under the key of the card; a need names it by its bare id. */
const key = (card: string) => `w_${card}`;
const sha = (t: string) => createHash("sha256").update(t).digest("hex");

function world() {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  const config = {
    connections: {
      c: {
        kind: "linear",
        workspace: "w",
        team: "A",
        api_key_env: "K",
        states: { ready: "Todo", in_progress: "Todo", in_review: "Todo", done: "Done" },
      },
    },
    projects: { p: { repo: "/r", connection: "c", owns: { teams: "A" } }, q: { repo: "/q" } },
    machines: { hq: { slots: 2 } },
  };
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(config));
  const loaded = loadConfig(join(home, ".devd", "config.json"));
  if (!loaded.ok) throw new Error("config");
  const clock = new FakeClock(START);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  opened.value.addGapResource("", "decision", "r");
  const sessions: [string, "em" | "tl" | "engineer", string | null, boolean][] = [
    ["em", "em", null, false],
    ["tl-p", "tl", "p", false],
    ["tl-q", "tl", "q", false],
    ["tl-none", "tl", null, false],
    ["eng", "engineer", "p", false],
    ["ver", "engineer", "p", true],
  ];
  for (const [id, role, project, verifier] of sessions)
    opened.value.insertSession({
      session_id: id,
      name: id,
      role,
      card_id: null,
      project,
      machine: "hq",
      runtime: "fake",
      handle: id,
      cwd: "/w",
      status: "running",
      started_at: 1,
      secret_hash: hashSessionSecret("s"),
      ...(verifier ? { verifier: true } : {}),
    });
  opened.value.close();
  const { factory } = fakeFactory({ one: new FakeTracker([]) });
  const run = async (argv: string[], as?: string) => {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock,
      env: {
        HOME: home,
        ...(as === undefined ? {} : { DEVD_SESSION_ID: as, DEVD_SESSION_SECRET: "s" }),
      },
      cwd: "/nonexistent",
      out: (t) => {
        out += t;
      },
      err: (t) => {
        err += t;
      },
      which: () => null,
      tracker: factory,
      reviewer: () => {
        throw new Error("no reviewer");
      },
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
    return { code: await main(argv, deps), out, err };
  };
  const withStore = <T>(f: (s: Store) => T): T => {
    const o = Store.open(join(home, ".devd", "devd.db"), clock);
    if (!o.ok) throw new Error("store");
    try {
      return f(o.value);
    } finally {
      o.value.close();
    }
  };
  const withStoreAsync = async (f: (s: Store) => Promise<void>): Promise<void> => {
    const o = Store.open(join(home, ".devd", "devd.db"), clock);
    if (!o.ok) throw new Error("store");
    try {
      await f(o.value);
    } finally {
      o.value.close();
    }
  };
  const rounds = new Map<string, number>();
  /** A text review of the card: the text is saved, and the review has a verdict. */
  const review = (card: string, text: string, verdict: "PASS" | "FAIL" = "PASS") =>
    withStore((s) => {
      const round = (rounds.get(card) ?? 0) + 1;
      rounds.set(card, round);
      s.saveCardText({
        card_id: key(card),
        connection: "c",
        title: "t",
        description: text,
        saved_at: clock.now(),
      });
      s.addSpecReview({
        card_id: key(card),
        round,
        verdict,
        reply: "",
        draft_sha256: sha(text),
        draft: text,
      });
      seedSpecState(s, key(card), verdict, text);
    });
  const need = (
    card: string,
    o: { kind?: string; by?: string; project?: string | null; kit?: string; what?: string } = {},
  ): number =>
    withStore((s) =>
      addOwnerNeed(s, {
        card,
        what: o.what ?? `ask of ${card}`,
        env: null,
        machine: "hq",
        project: o.project === undefined ? "p" : o.project,
        by: o.by ?? "eng",
        kind: o.kind ?? "decision",
        resource: "r",
        ...(o.kit === undefined ? {} : { kit: o.kit }),
      }),
    );
  /** A card with a reviewed text, a need after it, and a new text that passed. */
  const withdrawable = (card: string, o: Parameters<typeof need>[1] = {}) => {
    review(card, `v1 of ${card}: needs a key`);
    clock.advance(1000);
    const id = need(card, o);
    clock.advance(1000);
    review(card, `v2 of ${card}: no key`);
    clock.advance(1000);
    return id;
  };
  const unmet = (id: number) => withStore((s) => unmetOwnerNeeds(s).some((n) => n.id === id));
  const close = (id: number, as: string, reason = "the card no longer asks") =>
    run(["owner-need", "close", String(id), "--reason", reason], as);
  const digestLines = () =>
    withStore((s) =>
      buildOwnerDigest(s, loaded.value, { HOME: home }, clock.now(), { write: false }).lines.filter(
        (l) => l.startsWith("Withdrawn"),
      ),
    );
  return {
    run,
    withStore,
    withStoreAsync,
    review,
    need,
    withdrawable,
    unmet,
    close,
    digestLines,
    clock,
    loaded,
  };
}

describe("a tech lead withdraws a need of its card", () => {
  test("the TL of the project closes a need that an Engineer, a verifier or devd raised", async () => {
    const w = world();
    for (const [n, by] of ["eng", "ver", "devd"].entries()) {
      const card = `A-${n + 1}`;
      const id = w.withdrawable(card, { by });
      expect((await w.close(id, "tl-p")).code).toBe(0);
      expect(w.unmet(id)).toBe(false);
      w.withStore((s) => {
        const closed = s.eventsOfKind("owner_need.closed").find((e) => e.data.need === id);
        expect(closed?.data).toMatchObject({ withdrawn: true, by: "tl-p" });
        expect(s.needBlockerStates().find((b) => b.cause === `owner-need.${id}`)?.state).toBe(
          "closed",
        );
      });
    }
  });

  test("it works for each kind of need and writes no met event or grant", async () => {
    const w = world();
    for (const [n, kind] of KINDS.entries()) {
      const id = w.withdrawable(`A-${n + 1}`, { kind });
      expect((await w.close(id, "tl-p")).code).toBe(0);
    }
    w.withStore((s) => {
      expect(s.eventsOfKind("owner_need.met")).toEqual([]);
      expect(s.eventsOfKind("spend.granted")).toEqual([]);
      expect(s.eventsOfKind("owner_need.closed")).toHaveLength(KINDS.length);
    });
  });

  test("a need with no stored project takes the project of the card, else the TL is refused", async () => {
    const w = world();
    const id = w.withdrawable("A-1", { project: null });
    expect((await w.close(id, "tl-p")).code).not.toBe(0);
    expect(w.unmet(id)).toBe(true);
    expect((await w.close(id, "tl-none")).code).not.toBe(0);
    w.withStore((s) =>
      s.upsertTrackerCard({
        connection: "c",
        linear_id: LinearId.parse("A-1"),
        title: "t",
        state_id: "s",
        state_name: "Todo",
        url: "u",
        refreshed_at: 1,
      }),
    );
    expect((await w.close(id, "tl-p")).code).toBe(0);
  });

  test("others are refused and the need stays unmet", async () => {
    const w = world();
    const id = w.withdrawable("A-1");
    for (const who of ["tl-q", "tl-none", "eng", "ver"])
      expect((await w.close(id, who)).code).not.toBe(0);
    expect((await w.run(["owner-need", "close", String(id), "--reason", "x"])).code).not.toBe(0);
    expect((await w.close(id, "tl-p", "   ")).code).not.toBe(0);
    expect((await w.run(["owner-need", "close", String(id)], "tl-p")).code).not.toBe(0);
    expect(w.unmet(id)).toBe(true);
  });

  test("a card text that did not change is refused, before and after a new review of it", async () => {
    const w = world();
    w.review("A-1", "same text");
    w.clock.advance(1000);
    const id = w.need("A-1");
    w.clock.advance(1000);
    const early = await w.close(id, "tl-p");
    expect(early.code).not.toBe(0);
    expect(early.err).toContain("devd review spec");
    w.review("A-1", "same text");
    w.clock.advance(1000);
    expect((await w.close(id, "tl-p")).code).not.toBe(0);
    expect(w.unmet(id)).toBe(true);
  });

  test("a changed text with no PASS is refused", async () => {
    const w = world();
    w.review("A-1", "v1");
    w.clock.advance(1000);
    const id = w.need("A-1");
    w.clock.advance(1000);
    w.review("A-1", "v2", "FAIL");
    w.clock.advance(1000);
    expect((await w.close(id, "tl-p")).code).not.toBe(0);
    // A text edited after its PASS has no passed review either.
    w.review("A-1", "v3");
    w.withStore((s) =>
      s.saveCardText({
        card_id: key("A-1"),
        connection: "c",
        title: "t",
        description: "v4 edited",
        saved_at: 1,
      }),
    );
    expect((await w.close(id, "tl-p")).code).not.toBe(0);
    expect(w.unmet(id)).toBe(true);
  });

  test("a card with no review from before the need is refused", async () => {
    const w = world();
    const id = w.need("A-1");
    w.clock.advance(1000);
    w.review("A-1", "v1");
    w.clock.advance(1000);
    expect((await w.close(id, "tl-p")).code).not.toBe(0);
    expect(w.unmet(id)).toBe(true);
  });

  test("a review made in the same millisecond as the need is no baseline", async () => {
    const w = world();
    const id = w.need("A-1");
    w.review("A-1", "v1");
    w.clock.advance(1000);
    w.review("A-1", "v2");
    w.clock.advance(1000);
    expect((await w.close(id, "tl-p")).code).not.toBe(0);
    expect(w.unmet(id)).toBe(true);
  });

  test("a need of a test kit is refused for the TL and closed by the EM", async () => {
    const w = world();
    const id = w.withdrawable("A-1", { kit: "kit" });
    expect((await w.close(id, "tl-p")).code).not.toBe(0);
    expect(w.unmet(id)).toBe(true);
    expect((await w.close(id, "em")).code).toBe(0);
  });

  test("the EM closes with no text change and the digest has no withdrawn line", async () => {
    const w = world();
    const id = w.need("A-1");
    expect((await w.close(id, "em")).code).toBe(0);
    expect(w.unmet(id)).toBe(false);
    w.withStore((s) => {
      const [closed] = s.eventsOfKind("owner_need.closed");
      expect(closed?.data.withdrawn).toBeUndefined();
    });
    expect(w.digestLines()).toEqual([]);
  });
});

describe("the digest of withdrawals", () => {
  test("a line with what was asked, the card and the reason, until a digest is sent", async () => {
    const w = world();
    const id = w.withdrawable("A-1", { what: "a staging key" });
    expect((await w.close(id, "tl-p", "the export needs no key")).code).toBe(0);
    w.clock.advance(1000);
    const [line, ...more] = w.digestLines();
    expect(more).toEqual([]);
    expect(line).toContain("a staging key");
    expect(line).toContain("A-1");
    expect(line).toContain("the export needs no key");
    expect(w.digestLines()).toHaveLength(1);
    w.withStore((s) => {
      const d = buildOwnerDigest(s, w.loaded.value, { HOME: "/x" }, w.clock.now(), {
        write: false,
      });
      expect(d.you).toEqual([]);
      expect(d.verdict).not.toContain("need you");
    });
    w.withStore((s) => s.appendEvent("digest.sent", { lines: [] }));
    w.clock.advance(1000);
    expect(w.digestLines()).toEqual([]);
  });

  test("12 withdrawals give 10 lines and the count of 2 more", async () => {
    const w = world();
    for (let i = 1; i <= 12; i++) {
      const id = w.withdrawable(`A-${i}`, { what: `ask ${i}` });
      expect((await w.close(id, "tl-p", `reason ${i}`)).code).toBe(0);
    }
    const lines = w.digestLines();
    expect(lines).toHaveLength(10);
    w.withStore((s) => {
      const all = buildOwnerDigest(s, w.loaded.value, { HOME: "/x" }, w.clock.now(), {
        write: false,
      }).lines;
      expect(all.some((l) => l.includes("2 more"))).toBe(true);
    });
  });
});

describe("the resume of a withdrawn need", () => {
  /** One tick pass over the store, with an Engineer that is gone; returns the resume messages. */
  const tick = async (w: ReturnType<typeof world>, card: string, config: Config) => {
    const messages: string[] = [];
    await w.withStoreAsync(async (store) => {
      store.useScope(config);
      store.insertSession({
        session_id: `s-${card}`,
        name: `eng:${card}`,
        role: "engineer",
        card_id: card,
        project: "p",
        machine: "hq",
        runtime: "fake",
        handle: "h",
        cwd: "/w",
        status: "gone",
        started_at: 1,
      });
      const runner = new StubRunner();
      const { factory } = fakeFactory({ c: new FakeTracker([]) });
      const ctx: TickCtx = {
        config,
        tracker: factory,
        unlocked: async (body) => body(),
        lockLost: null,
        store,
        life: {
          store,
          runner,
          runnerFor: () => runner,
          machines: config.machines ?? {},
          maxEngineers: 1,
          clock: w.clock,
          lockDir: tempDir(),
          rolesDir: tempDir(),
          ensure: async () => ({ ok: true, value: undefined }),
        },
        version: "0.0.0",
        env: { HOME: tempDir() },
        seams: {
          scan: async () => ({ exitCode: 0, stdout: "{}", stderr: "" }),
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
        },
        escalation: { to: ["tl", "em", "owner"], afterTicks: 1 },
        tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
        tally: newTally(),
        resumed: { landed: false },
        failed: false,
      };
      const resume: ResumeStep = async (c, project, s, message) => {
        messages.push(message);
        recordAct(c, project, {
          key: s.key,
          card: s.card,
          session: s.session.session_id,
          action: "resume",
        });
      };
      await holdOwnerNeeds(ctx, "p", resume);
    });
    return messages;
  };

  test("the message names the reason and says that it is not a yes", async () => {
    const w = world();
    const id = w.withdrawable("A-1", { what: "a staging key" });
    expect((await w.close(id, "tl-p", "the export needs no key")).code).toBe(0);
    const [message, ...rest] = await tick(w, "A-1", w.loaded.value);
    expect(rest).toEqual([]);
    expect(message).toContain("the export needs no key");
    expect(message).toContain("not a yes");
    expect(message).toContain("tech lead");
  });

  test("a card with a second unmet need stays held", async () => {
    const w = world();
    const id = w.withdrawable("A-1");
    w.need("A-1", { what: "a second ask" });
    expect((await w.close(id, "tl-p")).code).toBe(0);
    expect(await tick(w, "A-1", w.loaded.value)).toEqual([]);
  });

  test("the EM close keeps the message of today", async () => {
    const w = world();
    const id = w.need("A-1");
    expect((await w.close(id, "em", "moot")).code).toBe(0);
    const [message] = await tick(w, "A-1", w.loaded.value);
    expect(message).toContain("was closed: moot");
    expect(message).not.toContain("not a yes");
  });
});
