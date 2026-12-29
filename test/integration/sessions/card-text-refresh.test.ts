import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { detachRecovery } from "../../../src/cli/message-delivery.ts";
import { main } from "../../../src/cli/router.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { err } from "../../../src/core/result.ts";
import type { Transport, TransportError } from "../../../src/remote/transport.ts";
import { promptSha } from "../../../src/sessions/first-prompt.ts";
import { engineerReadHash } from "../../../src/tick/card-rev.ts";
import type { TrackerError } from "../../../src/trackers/tracker.ts";
import { engineerRepo, ID1, queuedMessageId } from "../../helpers/engineer-repo.ts";
import { ran } from "../../helpers/fake-transport.ts";
import { storeVerify } from "../../helpers/ship-repo.ts";
import { approveTrackerText } from "../../helpers/spec-pass.ts";
import { A, setup } from "../../helpers/worker-setup.ts";

type T = Awaited<ReturnType<typeof engineerRepo>>;

const DOWN = 'connection "one": request failed: the fake tracker is down';
const stored = (t: T) => t.db((s) => s.getCardText("A-1", "one"));

/** Engineer A-1 spawned with a commit and a PASS verify, so a review can run. */
async function ready(): Promise<T> {
  const t = await engineerRepo();
  await t.spawn("A-1");
  await t.commit("A-1", "a.txt", "a\n", "Add a file");
  await t.verify("A-1");
  return t;
}

/** Removes the stored row, as if the card was never saved. */
function dropRow(t: T) {
  const db = new Database(t.dbPath);
  db.run("DELETE FROM card_texts WHERE card_id = 'A-1'");
  db.close();
}

/** Sets the stored row, then the tracker's text. */
function seed(t: T, saved: [string, string], live: [string, string]) {
  t.db((s) =>
    s.saveCardText({
      card_id: LinearId.parse("A-1"),
      connection: "one",
      title: saved[0],
      description: saved[1],
      saved_at: 500,
    }),
  );
  t.tracker.put("A-1", "In Progress", live[0], live[1]);
  approveTrackerText(t.dbPath, "A-1", live[0], live[1]);
}

const review = (t: T) => t.cli(["review", "--card", "A-1"], t.worktree("A-1"));

/** Records the stored title at the moment the runner resumes: the refresh must be done by then. */
function titleAtResume(t: T): { value: string | null | undefined } {
  const seen: { value: string | null | undefined } = { value: undefined };
  const real = t.runner.resume.bind(t.runner);
  t.runner.resume = (session, spec) => {
    seen.value = stored(t)?.title ?? null;
    return real(session, spec);
  };
  return seen;
}

/** A card in Todo with a gone Engineer session: resumable. */
async function gone(): Promise<T> {
  const t = await engineerRepo();
  await t.spawn("A-1");
  t.runner.kill(ID1);
  t.db((s) => s.recordSessionExit(ID1, null));
  // Legacy rows without a spec review remain resumable; these tests isolate text transport.
  const raw = new Database(t.dbPath);
  raw.run("DELETE FROM spec_reviews WHERE card_id = 'A-1'");
  raw.close();
  return t;
}

describe("keyed devd review refreshes the saved card text", () => {
  test("a changed text is saved and reviewed", async () => {
    const t = await ready();
    seed(t, ["old", "old text"], ["new", "new text"]);
    t.clock.advance(10_000);
    const res = await review(t);
    expect(res.err).toBe("");
    expect(stored(t)).toMatchObject({
      title: "new",
      description: "new text",
      saved_at: t.clock.now(),
    });
    expect(t.reviewer.prompts[0]).toContain("new text");
    expect(t.reviewer.prompts[0]).not.toContain("old text");
  });

  // A card allows three review rounds, so each test below makes at most three calls.
  const run = async (t: T, saved: [string, string], live: [string, string]) => {
    seed(t, saved, live);
    t.clock.advance(10_000);
    return review(t);
  };

  test("unchanged is not rewritten; a title or description change is saved", async () => {
    const t = await ready();
    const unchanged = await run(t, ["t", "d"], ["t", "d"]);
    expect(unchanged.err).toBe("");
    expect(stored(t)?.saved_at).toBe(500);

    const changes: [string, string][] = [
      ["t2", "d"],
      ["t", "d2"],
    ];
    for (const live of changes) {
      await run(t, ["t", "d"], live);
      expect(stored(t)).toMatchObject({
        title: live[0],
        description: live[1],
        saved_at: t.clock.now(),
      });
    }
  });

  test("a whitespace change is saved; a missing row is inserted", async () => {
    const t = await ready();
    await run(t, ["t", "d"], ["t", "d "]);
    expect(stored(t)).toMatchObject({ description: "d ", saved_at: t.clock.now() });
    dropRow(t);
    t.tracker.put("A-1", "In Progress", "t", "d");
    await review(t);
    expect(stored(t)).toMatchObject({ title: "t", description: "d" });
  });

  test("tracker down: the stored text with one warning, or the tracker error", async () => {
    const t = await ready();

    // Tracker down, no stored row: the tracker's error, no reviewer call.
    dropRow(t);
    t.tracker.failWith = { kind: "request-failed", detail: "the fake tracker is down" };
    const calls = t.reviewer.prompts.length;
    const noRow = await review(t);
    expect(noRow.code).not.toBe(0);
    expect(noRow.err).toContain(DOWN);
    expect(noRow.err).not.toContain("using the card text");
    expect(t.reviewer.prompts).toHaveLength(calls);
    expect(stored(t)).toBeNull();

    // Tracker down, stored row: the stored text, one warning line.
    seed(t, ["old", "old text"], ["new", "new text"]);
    const down = await review(t);
    expect(down.err).toBe(
      `devd review: warning: could not reach the tracker for card A-1 (${DOWN}); using the card text saved at ${new Date(500).toISOString()}\n`,
    );
    expect(t.reviewer.prompts.at(-1)).toContain("old text");
    expect(stored(t)).toMatchObject({ title: "old", saved_at: 500 });
  });
});

describe("resume refreshes the saved card text", () => {
  const down: TrackerError = { kind: "request-failed", detail: "the fake tracker is down" };
  /** Makes the Engineer's process end again, so the next resume or tell starts it. */
  function regone(t: T) {
    t.runner.kill(ID1);
    t.db((s) => s.recordSessionExit(ID1, null));
    t.tracker.failWith = null;
  }

  test("manual resume: saved before the runner starts, kept when the tracker is down", async () => {
    const t = await gone();
    seed(t, ["old", "old text"], ["new", "new text"]);
    t.clock.advance(10_000);
    const before = t.tracker.calls.length;
    const seen = titleAtResume(t);
    const res = await t.cli(["resume", "eng:A-1"]);
    expect(res).toMatchObject({ code: 0, err: "" });
    expect(seen.value).toBe("new");
    expect(stored(t)).toMatchObject({ title: "new", saved_at: t.clock.now() });
    expect(t.tracker.calls.slice(before).some((c) => c.op === "card")).toBe(true);

    // No stored row: the text is saved at the clock time.
    regone(t);
    dropRow(t);
    t.clock.advance(10_000);
    const fresh = await t.cli(["resume", "eng:A-1"]);
    expect(fresh).toMatchObject({ code: 0, err: "" });
    expect(stored(t)).toMatchObject({ title: "new", saved_at: t.clock.now() });

    // Tracker down with a stored row: it is kept, one warning.
    regone(t);
    seed(t, ["old", "old text"], ["new", "new text"]);
    t.tracker.failWith = down;
    const kept = await t.cli(["resume", "eng:A-1"]);
    expect(kept.code).toBe(0);
    expect(kept.err).toBe(
      `devd resume: warning: could not reach the tracker for card A-1 (${DOWN}); using the card text saved at ${new Date(500).toISOString()}\n`,
    );
    expect(stored(t)?.title).toBe("old");

    // Tracker down with no row: the resume happens, no row, the not-read line.
    regone(t);
    dropRow(t);
    t.tracker.failWith = down;
    const none = await t.cli(["resume", "eng:A-1"]);
    expect(none.code).toBe(0);
    expect(none.err).toBe(
      `devd resume: warning: could not read card A-1 from the tracker (${DOWN}); the saved card text, if any, is kept\n`,
    );
    expect(stored(t)).toBeNull();
    expect(t.runner.resumes).toHaveLength(4);
  });

  test("auto-resume: saved before the runner starts; retains saved text when the tracker is down", async () => {
    // A message resumes a gone session at most three times, so three calls here.
    const t = await gone();
    dropRow(t);
    t.tracker.put("A-1", "In Progress", "new", "new text");
    approveTrackerText(t.dbPath, "A-1", "new", "new text");
    approveTrackerText(t.dbPath, "A-1", "new", "new text");
    t.clock.advance(10_000);
    const seen = titleAtResume(t);
    const tell = await t.detachedTell(["tell", "eng:A-1", "hi"]);
    expect(tell.code).toBe(0);
    expect(tell.launched).toHaveLength(0);
    const id = queuedMessageId(tell.out);
    const childEnv = t.recoveryEnvFor(id);
    expect(childEnv.DEVD_TEST_KEY_ONE).toBe("sentinel-value-one");
    expect(childEnv.ANTHROPIC_API_KEY).toBeUndefined();
    expect(childEnv.DEVD_SESSION_ID).toBeUndefined();
    const captured = t.depsOf();
    const launchArgs: string[][] = [];
    const launchEnvs: Record<string, string>[] = [];
    detachRecovery(id, "eng:A-1", captured.deps.env, t.clock, undefined, (args, options) => {
      launchArgs.push([...args]);
      launchEnvs.push(options.env);
      return { pid: 1, unref: () => {} };
    });
    expect(launchArgs.flat()).not.toContain("sentinel-value-one");
    expect(launchEnvs[0]?.DEVD_TEST_KEY_ONE).toBe("sentinel-value-one");
    expect(Object.keys(launchEnvs[0] ?? {}).filter((key) => key.startsWith("DEVD_"))).toEqual([
      "DEVD_TEST_KEY_ONE",
    ]);
    const noKeyEnv = t.recoveryEnvFor(id, t.repo.dir, t.clock, { DEVD_TEST_KEY_ONE: undefined });
    expect(noKeyEnv.DEVD_TEST_KEY_ONE).toBeUndefined();
    const recovered = await t.cli(["tick"]);
    expect(recovered.code).toBe(0);
    expect(recovered.out + recovered.err).not.toContain("sentinel-value-one");
    expect(seen.value).toBe("new");
    expect(stored(t)).toMatchObject({ title: "new", saved_at: t.clock.now() });

    regone(t);
    seed(t, ["old", "old text"], ["new", "new text"]);
    t.tracker.failWith = down;
    const kept = await t.detachedTell(["tell", "eng:A-1", "third"]);
    expect(kept.launched).toHaveLength(0);
    const downTick = await t.cli(["tick"]);
    expect(downTick.out + downTick.err).not.toContain("sentinel-value-one");
    expect(t.db((s) => s.getSession(ID1)?.status)).toBe("running");
    expect(t.db((s) => s.listEvents().some((event) => event.kind === "session.auto-resume"))).toBe(
      true,
    );
    expect(stored(t)?.title).toBe("old");

    regone(t);
    dropRow(t);
    t.tracker.failWith = down;
    const none = await t.detachedTell(["tell", "eng:A-1", "fourth"]);
    expect(none.launched).toHaveLength(0);
    await t.cli(["tick"]);
    expect(t.db((s) => s.getSession(ID1)?.status)).toBe("running");
    expect(t.db((s) => s.listEvents().some((event) => event.kind === "session.auto-resume"))).toBe(
      true,
    );
    expect(stored(t)).toBeNull();
    expect(t.runner.resumes).toHaveLength(3);
  });

  test("a TL or EM resume, and a resume with no key, make no tracker call", async () => {
    const t = await gone();
    const others: [string[], string][] = [
      [["spawn", "em"], "em"],
      [["spawn", "tl", "--project", "p1"], "tl:p1"],
    ];
    for (const [spawnArgs, name] of others) {
      expect((await t.cli(spawnArgs)).code).toBe(0);
      await t.cli(["stop", name]);
      const before = t.tracker.calls.length;
      expect((await t.cli(["resume", name])).code).toBe(0);
      expect(t.tracker.calls.length).toBe(before);
    }
    const before = t.tracker.calls.length;
    const res = await t.cli(["resume", "eng:A-1"], t.repo.dir, { DEVD_TEST_KEY_ONE: "" });
    expect(res).toMatchObject({ code: 0, err: "" });
    expect(t.tracker.calls.length).toBe(before);
  });
});

describe("a remote resume carries the card text", () => {
  const SSH = { host: "vm-1", user: "dev", key: "/k" };
  const down: TrackerError = { kind: "request-failed", detail: "the fake tracker is down" };
  type Req = { session_id: string; message: string; card_text?: Record<string, string> };

  /** A gone Engineer whose row is on machine `a`, and a worker that records its resume requests. */
  async function remote() {
    const t = await gone();
    const config = join(t.repo.home, ".devd", "config.json");
    const now = JSON.parse(readFileSync(config, "utf8"));
    now.machines = { a: { slots: 2, ssh: SSH, repos: { p1: [t.repo.dir] } } };
    writeFileSync(config, JSON.stringify(now));
    const db = new Database(t.dbPath);
    db.run("UPDATE sessions SET machine = 'a'");
    db.close();
    t.db((s) => s.recordSessionExit(ID1, null));
    const requests: Req[] = [];
    const transport: Transport = {
      async exec(_machine, argv, opts) {
        if (argv.join(" ") !== "devd worker resume")
          return err<TransportError>({ kind: "invalid-request", detail: `unexpected ${argv}` });
        requests.push(JSON.parse(opts.stdin ?? "{}"));
        return ran(
          0,
          `${JSON.stringify({ result: "resumed", session_id: ID1, name: "eng:A-1", secret_hash: "a".repeat(64) })}\n`,
        );
      },
    };
    const resume = async (env: Record<string, string | undefined> = {}) => {
      const captured = t.depsOf(t.repo.dir, env);
      const code = await main(["resume", "eng:A-1"], { ...captured.deps, transport });
      return { code, err: captured.err() };
    };
    const seed = (saved: [string, string]) => {
      t.db((s) =>
        s.saveCardText({
          card_id: LinearId.parse("A-1"),
          connection: "one",
          title: saved[0],
          description: saved[1],
          saved_at: 500,
        }),
      );
      approveTrackerText(t.dbPath, "A-1", saved[0], saved[1]);
    };
    return { t, requests, resume, seed, transport };
  }
  const text = (title: string, description: string) => ({ connection: "one", title, description });

  test("remote resume delivers the exact local continuation through the worker handler", async () => {
    const t = await engineerRepo();
    await t.spawn("A-1");
    await t.commit("A-1", "change.txt", "change", "change");
    const key = await t.repo.key(t.worktree("A-1"));
    t.db((s) =>
      s.recordReviewVerdict({
        card_id: "A-1",
        base_commit: key.base,
        head_tree: key.tree,
        round: 1,
        verdict: "FAIL",
        findings: '[{"id":"LOW-1"}]',
      }),
    );
    // Neither assembly has a current change key.
    await t.repo.gitIn(t.worktree("A-1"), ["reset", "--hard", "HEAD^"]);
    const manager = "Manager says: keep this exact text.\nSecond line.";
    t.runner.kill(ID1);
    t.db((s) => s.recordSessionExit(ID1, null));
    expect((await t.cli(["resume", "eng:A-1", "--message", manager])).code).toBe(0);
    const local = t.runner.resumes.at(-1)?.spec.firstMessage;
    expect(local).toBe(
      `${manager}\n\nContinuation facts:\nCard A-1: Greet the user\n\nThe app greets the user by name.\n\n## Acceptance criteria\nC1 | kind: pre-merge | assert: It greets.\nReview: unknown; latest recorded FAIL at base ${key.base}, tree ${key.tree}; findings: LOW-1; run devd review --card A-1\nVerification: unknown (ship carry readiness unavailable); run devd verify --card A-1 --check .devd/check.json\nFull verification: unknown (ship carry readiness unavailable); run devd verify --full --card A-1\nLanding: unknown; run devd ship A-1\nDelivery: unknown; the card has not landed`,
    );
    expect(local).toContain(
      `Review: unknown; latest recorded FAIL at base ${key.base}, tree ${key.tree}; findings: LOW-1; run devd review --card A-1`,
    );
    expect(local).toContain("## Acceptance criteria\nC1 | kind: pre-merge | assert: It greets.");
    expect(local).toContain("Verification: unknown (ship carry readiness unavailable)");
    expect(local).toContain("Full verification: unknown (ship carry readiness unavailable)");
    expect(local).toContain("Delivery: unknown; the card has not landed");
    t.runner.kill(ID1);
    t.db((s) => s.recordSessionExit(ID1, null));
    const config = join(t.repo.home, ".devd", "config.json");
    const settings = JSON.parse(readFileSync(config, "utf8"));
    settings.machines = { a: { slots: 2, ssh: SSH, repos: { p1: [t.repo.dir] } } };
    writeFileSync(config, JSON.stringify(settings));
    const db = new Database(t.dbPath);
    db.run("UPDATE sessions SET machine = 'a'");
    db.close();
    const w = await setup();
    expect((await w.start({ attempt: ID1, card: "A-1" })).code).toBe(0);
    expect((await w.cli(["worker", "stop"], JSON.stringify({ session_id: ID1 }))).code).toBe(0);
    const workerHash: { value: string | null } = { value: null };
    const workerResume = w.fake.resume.bind(w.fake);
    w.fake.resume = (session, spec) => {
      workerHash.value = w.inStore((s) => s.getFirstPrompt("eng:A-1"));
      return workerResume(session, spec);
    };
    let request = "";
    const transport: Transport = {
      async exec(_machine, argv, opts) {
        expect(argv).toEqual(["devd", "worker", "resume"]);
        request = opts.stdin ?? "";
        const response = await w.cli(["worker", "resume"], request);
        return ran(response.code, response.out, response.err);
      },
    };
    const beforeAttempt = t.db((s) => s.sessionAttempt(ID1));
    approveTrackerText(
      join(w.home, ".devd", "devd.db"),
      "A-1",
      t.tracker.cards.get("A-1")?.title ?? "",
      t.tracker.descriptions.get("A-1") ?? "",
    );
    const captured = t.depsOf();
    const code = await main(["resume", "eng:A-1", "--message", manager], {
      ...captured.deps,
      transport,
    });
    expect(code).toBe(0);
    const sent = JSON.parse(request);
    expect(sent.session_id).toBe(ID1);
    expect(sent.message).toBe(local);
    expect(sent.message).toStartWith(`${manager}\n\nContinuation facts:\n`);
    expect(w.fake.resumes.at(-1)?.spec.firstMessage).toBe(local);
    expect(t.db((s) => s.getFirstPrompt("eng:A-1"))).toBe(promptSha(local ?? ""));
    expect(workerHash.value).toBe(promptSha(local ?? ""));
    const attempt = t.db((s) => s.sessionAttempt(ID1));
    expect(attempt).toBeGreaterThan(beforeAttempt);
    expect(attempt).toBe(
      t.db(
        (s) =>
          s
            .sessionEvents(ID1)
            .filter((event) => event.kind === "session.resume")
            .at(-1)?.id ?? 0,
      ),
    );
    expect(t.db((s) => s.getSession(ID1)?.session_id)).toBe(ID1);
  });

  test("automatic remote restart carries the same continuation as a local restart", async () => {
    const local = await engineerRepo();
    await local.spawn("A-1");
    local.runner.kill(ID1);
    local.db((s) => s.recordSessionExit(ID1, null));
    const manager = "Automatic restart: keep these criteria.";
    const localQueued = await local.detachedTell(["tell", "eng:A-1", manager]);
    expect(localQueued.err).toBe("");
    expect(localQueued.launched).toHaveLength(0);
    await local.cli(["tick"]);
    const localPrompt = local.runner.resumes.at(-1)?.spec.firstMessage ?? "";
    const marker = "\n\nContinuation facts:\n";
    expect(localPrompt).toContain(marker);
    expect(localPrompt).toContain(manager);
    const { t, requests, transport } = await remote();
    const captured = t.depsOf(t.repo.dir, {
      DEVD_SESSION_ID: undefined,
      DEVD_SESSION_SECRET: undefined,
    });
    const launched: number[] = [];
    expect(
      await main(["tell", "eng:A-1", manager], {
        ...captured.deps,
        transport,
        detachRecovery: (id) => launched.push(id),
      }),
    ).toBe(0);
    expect(captured.err()).toBe("");
    expect(launched).toHaveLength(0);
    expect(await main(["tick"], { ...captured.deps, transport })).toBe(0);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.session_id).toBe(ID1);
    expect(requests[0]?.message).toContain(manager);
    expect(requests[0]?.message.slice(requests[0]?.message.indexOf(marker))).toBe(
      localPrompt.slice(localPrompt.indexOf(marker)),
    );
    expect(t.db((s) => s.getSession(ID1)?.auto_resumes)).toBe(1);
  });

  test("a remote request carries the HQ continuation section", async () => {
    const { requests, resume } = await remote();
    expect((await resume()).code).toBe(0);
    expect(requests[0]?.message).toContain("\n\nContinuation facts:\nCard A-1:");
  });

  test("a remote resume does not treat an HQ checkout review as current", async () => {
    const { t, requests, resume } = await remote();
    await t.commit("A-1", "hq-only.txt", "old", "HQ change");
    const key = await t.repo.key(t.worktree("A-1"));
    t.db((s) =>
      s.recordReviewVerdict({
        card_id: "A-1",
        base_commit: key.base,
        head_tree: key.tree,
        round: 1,
        verdict: "PASS",
        findings: "[]",
      }),
    );
    t.db((s) => storeVerify(s, "A-1", key, true));
    expect(t.db((s) => s.reviewPassed("A-1", key.base, key.tree))).toBe(true);
    expect(
      t.db((s) => s.getVerification(CardId.parse("A-1"), key.base, key.tree, "static")?.passed),
    ).toBe(true);
    expect(
      t.db((s) => s.getVerification(CardId.parse("A-1"), key.base, key.tree, "full")?.passed),
    ).toBe(true);
    expect((await resume()).code).toBe(0);
    expect(requests[0]?.message).toContain(
      "Verification: unknown (ship carry readiness unavailable)",
    );
    expect(requests[0]?.message).toContain(
      "Full verification: unknown (ship carry readiness unavailable)",
    );
    expect(requests[0]?.message).toContain("Review: unknown; run devd review --card A-1");
    expect(requests[0]?.message).not.toContain("Review: satisfied");
  });

  test("an unavailable HQ worktree leaves worker-only facts unknown", async () => {
    const { t, requests, resume } = await remote();
    const db = new Database(t.dbPath);
    db.run("DELETE FROM worktrees WHERE card_id = 'A-1' AND machine = 'hq'");
    db.close();
    expect((await resume()).code).toBe(0);
    expect(requests[0]?.message).toContain("Review: unknown; run devd review --card A-1");
    expect(requests[0]?.message).toContain(
      "Verification: unknown (ship carry readiness unavailable)",
    );
    expect(requests[0]?.message).toContain("Delivery: unknown; the card has not landed");
    expect(requests[0]?.message).not.toContain("Review: satisfied");
  });

  test("remote transport failure restores the prompt hash and attempt exactly", async () => {
    const { t } = await remote();
    t.db((s) => s.setFirstPrompt("eng:A-1", "previous-hash"));
    const before = t.db((s) => ({
      row: s.getSession(ID1),
      attempt: s.sessionAttempt(ID1),
      hash: s.getFirstPrompt("eng:A-1"),
      events: s.sessionEvents(ID1),
    }));
    let request = "";
    const transport: Transport = {
      async exec(_machine, _argv, opts) {
        request = opts.stdin ?? "";
        return err<TransportError>({ kind: "invalid-request", detail: "transport failed" });
      },
    };
    const manager = "Explicit manager text";
    const captured = t.depsOf();
    expect(
      await main(["resume", "eng:A-1", "--message", manager], { ...captured.deps, transport }),
    ).not.toBe(0);
    expect(JSON.parse(request).message).toStartWith(`${manager}\n\nContinuation facts:\n`);
    expect(
      t.db((s) => ({
        row: s.getSession(ID1),
        attempt: s.sessionAttempt(ID1),
        hash: s.getFirstPrompt("eng:A-1"),
        events: s.sessionEvents(ID1),
      })),
    ).toEqual(before);
  });

  test("the changed tracker text is sent and saved on HQ", async () => {
    const { t, requests, resume, seed } = await remote();
    seed(["old", "old text"]);
    t.tracker.put("A-1", "In Progress", "new", "new text");
    approveTrackerText(t.dbPath, "A-1", "new", "new text");
    const res = await resume();
    expect(res).toEqual({ code: 0, err: "" });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.card_text).toEqual(text("new", "new text"));
    expect(stored(t)).toMatchObject({ title: "new", description: "new text" });
  });

  test("an emptied description is sent and saved as the empty string", async () => {
    const { t, requests, resume, seed } = await remote();
    seed(["old", "old text"]);
    t.tracker.put("A-1", "In Progress", "old", "");
    approveTrackerText(t.dbPath, "A-1", "old", "");
    expect((await resume()).code).toBe(0);
    expect(requests[0]?.card_text).toEqual(text("old", ""));
    expect(stored(t)?.description).toBe("");

    // The worker that gets this request saves the empty description too.
    const w = await setup();
    expect((await w.start({ attempt: A, card: "A-1" })).code).toBe(0);
    await w.cli(["worker", "stop"], JSON.stringify({ session_id: A }));
    const sent = { ...requests[0], session_id: A };
    const saved = () => w.inStore((st) => st.getCardText(LinearId.parse("A-1"), "one"));
    expect(saved()?.description).toBe("Say hello.");
    const before = w.inStore((st) => engineerReadHash(st, "A-1"));
    approveTrackerText(join(w.home, ".devd", "devd.db"), "A-1", "old", "");
    expect((await w.cli(["worker", "resume"], JSON.stringify(sent))).code).toBe(0);
    expect(saved()?.description).toBe("");
    expect(w.inStore((st) => engineerReadHash(st, "A-1"))).not.toBe(before);
  });

  test("a tracker that is down sends the saved copy with one warning", async () => {
    const { t, requests, resume, seed } = await remote();
    seed(["old", "old text"]);
    t.tracker.failWith = down;
    const res = await resume();
    expect(res.code).toBe(0);
    expect(requests[0]?.card_text).toEqual(text("old", "old text"));
    expect(res.err).toBe(
      `devd resume: warning: could not reach the tracker for card A-1 (${DOWN}); using the card text saved at ${new Date(500).toISOString()}\n`,
    );
  });

  test("a host without a key sends the saved copy and says nothing", async () => {
    const { t, requests, resume, seed } = await remote();
    seed(["old", "old text"]);
    const before = t.tracker.calls.length;
    const res = await resume({ DEVD_TEST_KEY_ONE: "" });
    expect(res).toEqual({ code: 0, err: "" });
    expect(requests[0]?.card_text).toEqual(text("old", "old text"));
    expect(t.tracker.calls.length).toBe(before);
  });

  test("with no saved copy, a failed read and a missing key send no card text", async () => {
    const a = await remote();
    dropRow(a.t);
    a.t.tracker.failWith = down;
    expect((await a.resume()).code).toBe(0);
    expect(a.requests[0]).toBeDefined();
    expect(a.requests[0]).not.toHaveProperty("card_text");

    const b = await remote();
    dropRow(b.t);
    expect((await b.resume({ DEVD_TEST_KEY_ONE: "" })).code).toBe(0);
    expect(b.requests[0]).toBeDefined();
    expect(b.requests[0]).not.toHaveProperty("card_text");
  });
});
