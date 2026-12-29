/** One verifier session verifies every card that landed in an installed release. */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { endFinishedVerifiers } from "../../../src/tick/verify-landed.ts";
import type { GitRunner } from "../../../src/vcs/git.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { C1, C2, C3, C4, world } from "../../helpers/verify-landed-world.ts";

const SECRET = "release-secret";
const MIN = 60_000;
const TEXT =
  "## Acceptance criteria\n\nC1 | kind: unit | assert: Local.\nC2 | kind: post-deploy | actor: verifier | host: hq | output: /var/proofs/out.txt | assert: Live on HQ.\nC3 | kind: post-merge | assert: Main.\n";

/** The tags of the repo: a version to the commits that its tag holds. */
type Tags = Record<string, string[]>;

function releaseWorld(tags: Tags, version: string) {
  // The tags of the repo, as `git tag --list` prints them; every other git call succeeds.
  const git: GitRunner = async ({ args }) =>
    ok({
      exitCode: 0,
      stdout:
        args[0] === "tag"
          ? Object.keys(tags)
              .map((v) => `v${v}\n`)
              .join("")
          : "",
      stderr: "",
    });
  const w = world(null, { name: "hq", installed: true }, git, undefined, {
    version,
    inTag: async (_repo, v, commits) => {
      const held = tags[v];
      return held === undefined ? null : commits.filter((c) => held.includes(c));
    },
  });
  // The session of the stub spawn gets a secret, so that it may call `devd pmv report`.
  const spawn = w.ctx.seams.spawn;
  if (spawn === undefined) throw new Error("no spawn seam");
  Object.assign(w.ctx.seams, {
    spawn: async (argv: readonly string[], repo: string) => {
      const res = await spawn(argv, repo);
      const db = new Database(join(w.ctx.env.HOME ?? "", "devd.db"));
      try {
        db.run("UPDATE sessions SET secret_hash = ?", [hashSessionSecret(SECRET)]);
      } finally {
        db.close();
      }
      return res;
    },
  });
  const land = (id: string, commit: string) => {
    w.store.saveCardText({
      card_id: LinearId.parse(id),
      connection: "c",
      title: "T",
      description: TEXT,
      saved_at: 1,
    });
    const session = crypto.randomUUID();
    w.store.insertSession({
      session_id: session,
      name: `eng:${id}`,
      role: "engineer",
      card_id: id,
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: session,
      cwd: "/r",
      status: "gone",
      started_at: 1_000,
    });
    const card = CardId.parse(id);
    w.store.recordMerge({
      card_id: card,
      repo: Object.values(w.ctx.config.projects ?? {})[0]?.repo ?? "",
      merge_time: 1,
      card_class: "1-3",
    });
    w.clock.advance(MIN);
    w.store.appendEvent("card.landed", { card: id, connection: "c", seq: 1, commit, repos: [] });
    w.store.recordLanding(card, commit);
  };
  /** One pass of the tick: the verify rule, then the rule that ends a finished verifier. */
  const tick = async () => {
    await w.run();
    await endFinishedVerifiers(w.ctx);
  };
  /** The record of a session of the release before, which names `card` with `commit`. */
  const plant = (card: string, commit: string) =>
    w.store.appendEvent("verify.batch", {
      session: `earlier-${card}`,
      release: "earlier",
      cards: [{ card, commit, seq: 1 }],
    });
  const install = (next: string) => Object.assign(w.ctx, { version: next });
  const batches = () =>
    w.store.eventsOfKind("verify.batch").filter((e) => e.data.release !== "earlier");
  const verifiers = () => w.store.listSessions().filter((r) => r.verifier === true);
  /** `devd pmv report` as the session of the release, for one card. */
  const report = async (
    session: string,
    card: string,
    verdict: "PASS" | "FAIL",
  ): Promise<{ code: number; err: string }> => {
    const home = w.ctx.env.HOME ?? "";
    writeFileSync(join(home, "config.json"), JSON.stringify({ claude_model: "m" }));
    mkdirSync(join(home, "proofs"), { recursive: true });
    const path = join(home, `${card}-verdict.json`);
    const entry = (n: number) => ({
      n,
      verdict,
      evidence: verdict === "FAIL" ? "GET /health gave 500" : "ran it: ok",
      command: "cmd",
      output: "out",
    });
    writeFileSync(path, JSON.stringify({ criteria: [entry(2), entry(3)] }));
    let err = "";
    const { factory } = fakeFactory({});
    const deps: CliDeps = {
      clock: w.clock,
      env: { HOME: home, DEVD_HOME: home, DEVD_SESSION_ID: session, DEVD_SESSION_SECRET: SECRET },
      cwd: home,
      out: () => {},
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
        throw new Error("no runner");
      },
      codeHost: () => {
        throw new Error("no code host");
      },
      git: () => async () => ok({ exitCode: 0, stdout: "", stderr: "" }),
      readStdin: async () => "",
    };
    const code = await main(["pmv", "report", "--card", card, "--file", path], deps);
    return { code, err };
  };
  return { w, land, plant, tick, install, batches, verifiers, report };
}

const cardsOf = (e: { data: Record<string, unknown> } | undefined): string[] =>
  (Array.isArray(e?.data.cards) ? e.data.cards : []).map((c: { card: string }) => c.card);

describe("one verifier session for the cards of an installed release", () => {
  test("C1: one session names the release and exactly the cards of it", async () => {
    // X is in the release before and has no verdict, A and B are in the installed one, Y is in none.
    const tags: Tags = { "1.0.0": [C1], "1.0.1": [C1, C2, C3] };
    const t = releaseWorld(tags, "1.0.1");
    t.land("X-1", C1);
    t.plant("X-1", C1);
    t.land("A-1", C2);
    t.land("B-1", C3);
    t.land("Y-1", C4);
    await t.tick();

    expect(t.w.spawned).toHaveLength(1);
    expect(t.verifiers()).toHaveLength(1);
    const batch = t.batches().at(-1);
    expect(batch?.data.release).toBe("1.0.1");
    expect(cardsOf(batch)).toEqual(["X-1", "A-1", "B-1"]);
    // The start of the session is X's; A and B have their own start rows with the release id.
    const starts = t.w.store.eventsOfKind("verify.started").map((e) => e.data);
    expect(starts.map((d) => d.card)).toEqual(["X-1", "A-1", "B-1"]);
    expect(starts.at(-1)?.release).toBe("1.0.1");
  });

  test("a card of the release before with no verdict joins the installed release", async () => {
    const tags: Tags = { "1.0.0": [C1], "1.0.1": [C1, C2] };
    const t = releaseWorld(tags, "1.0.1");
    t.land("X-1", C1);
    t.plant("X-1", C1);
    t.land("A-1", C2);
    await t.tick();
    await t.tick();
    expect(t.w.spawned).toHaveLength(1);
    expect(t.batches().map((b) => cardsOf(b))).toEqual([["X-1", "A-1"]]);
    expect(t.w.store.getPmvVerdict("X-1", C1)).toBeNull();
    const noted = t.w.store.eventsOfKind("tick.deferral").filter((e) => e.data.card === "X-1");
    expect(noted.some((e) => String(e.data.error).includes("release before"))).toBe(false);
  });

  test("a card of a release across a minor version joins the installed release", async () => {
    const tags: Tags = { "0.9.40": [C1], "0.10.0": [C1, C2] };
    const t = releaseWorld(tags, "0.10.0");
    t.land("X-1", C1);
    t.plant("X-1", C1);
    t.land("A-1", C2);
    await t.tick();
    expect(t.batches().map((b) => cardsOf(b))).toEqual([["X-1", "A-1"]]);
    expect(t.w.spawned).toHaveLength(1);
  });

  test("C2: each card gets its own verdict through the real report, and a failed card fails no other", async () => {
    const tags: Tags = { "1.0.1": [C1, C2] };
    const t = releaseWorld(tags, "1.0.1");
    t.land("A-1", C1);
    t.land("B-1", C2);
    await t.tick();
    const session = t.verifiers()[0];
    expect(session).toBeDefined();
    if (session === undefined) return;

    expect((await t.report(session.session_id, "A-1", "PASS")).code).toBe(0);
    await t.tick();
    // B has not reported: neither the tick nor the end of card A stops the shared session.
    t.w.store.endCard("A-1", "done");
    expect(t.w.store.getSession(session.session_id)?.state).toBe("running");
    const failed = await t.report(session.session_id, "B-1", "FAIL");
    expect(failed.err).toBe("");
    expect(failed.code).toBe(1);

    expect(t.w.store.getPmvVerdict("A-1", C1)?.verdict).toBe("PASS");
    expect(t.w.store.getPmvVerdict("B-1", C2)?.verdict).toBe("FAIL");
    expect(t.w.store.getPmvVerdict("A-1", C2)).toBeNull();
    await t.tick();
    expect(t.w.store.getSession(session.session_id)?.state).not.toBe("running");
    expect(t.w.errors()).toEqual([]);
  });

  test("a session that is not a member of the card is refused", async () => {
    const tags: Tags = { "1.0.1": [C1, C2] };
    const t = releaseWorld(tags, "1.0.1");
    t.land("A-1", C1);
    t.land("B-1", C2);
    t.land("Z-1", C3);
    await t.tick();
    const session = t.verifiers()[0];
    if (session === undefined) throw new Error("no session");
    const refused = await t.report(session.session_id, "Z-1", "PASS");
    expect(refused.code).toBe(2);
    expect(refused.err).toContain("not the verifier of Z-1");
    expect(t.w.store.getPmvVerdict("Z-1", C3)).toBeNull();
  });

  test("C3: a card that lands after the session started goes to the session of the next release", async () => {
    const tags: Tags = { "1.0.1": [C1, C2], "1.0.2": [C1, C2, C3] };
    const t = releaseWorld(tags, "1.0.1");
    t.land("A-1", C1);
    t.land("B-1", C2);
    await t.tick();
    const first = t.verifiers()[0];
    if (first === undefined) throw new Error("no session");
    t.land("C-1", C3);
    await t.tick();
    expect(t.batches()).toHaveLength(1);
    expect(cardsOf(t.batches()[0])).toEqual(["A-1", "B-1"]);

    await t.report(first.session_id, "A-1", "PASS");
    await t.report(first.session_id, "B-1", "PASS");
    await t.tick();
    t.install("1.0.2");
    await t.tick();
    expect(t.batches()).toHaveLength(2);
    expect(cardsOf(t.batches()[1])).toEqual(["C-1"]);
    expect(t.batches()[1]?.data.session).not.toBe(first.session_id);
  });

  test("C4: the cards are walked oldest landing first, not by id", async () => {
    const tags: Tags = { "1.0.1": [C1, C2, C3] };
    const t = releaseWorld(tags, "1.0.1");
    t.land("A-5", C1);
    t.land("A-9", C2);
    t.land("A-2", C3);
    await t.tick();
    expect(cardsOf(t.batches()[0])).toEqual(["A-5", "A-9", "A-2"]);
    const lead = t.verifiers()[0];
    expect(lead?.card_id).toBe("A-5");
    const prompt = t.w.spawned[0]?.at(-1) ?? "";
    expect(prompt.indexOf("A-9")).toBeLessThan(prompt.indexOf("A-2"));
  });

  test("C5: three ticks leave one session, and a finished release starts none", async () => {
    const tags: Tags = { "1.0.1": [C1, C2] };
    const t = releaseWorld(tags, "1.0.1");
    t.land("A-1", C1);
    t.land("B-1", C2);
    await t.tick();
    await t.tick();
    await t.tick();
    expect(t.verifiers()).toHaveLength(1);
    expect(t.batches()).toHaveLength(1);

    const session = t.verifiers()[0];
    if (session === undefined) throw new Error("no session");
    await t.report(session.session_id, "A-1", "PASS");
    await t.report(session.session_id, "B-1", "FAIL");
    await t.tick();
    await t.tick();
    expect(t.verifiers()).toHaveLength(1);
    expect(t.batches()).toHaveLength(1);
    expect(t.w.store.getPmvVerdict("A-1", C1)?.verdict).toBe("PASS");
    expect(t.w.store.getPmvVerdict("B-1", C2)?.verdict).toBe("FAIL");
  });

  test("a repo whose environment is a web origin keeps one session per card", async () => {
    const w = world();
    w.engineer();
    w.land(C1);
    await w.run();
    expect(w.store.eventsOfKind("verify.batch")).toHaveLength(0);
    expect(w.live()).toContain("verifier");
  });
});
