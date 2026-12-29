/**
 * The rehearsal of a live check through the real CLI on a real repo: the review refusal, the
 * rehearsal start on the pushed branch commit, its report, `devd done` refused, the corrected
 * script and the review that then starts; and the correction of a live check by its Engineer.
 */
import { Database } from "bun:sqlite";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EXIT_RETRY } from "../../../src/cli/deps.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { engineerRepo } from "../../helpers/engineer-repo.ts";
import { storeReview } from "../../helpers/ship-repo.ts";
import { tempDir } from "../../helpers/tmp.ts";

setDefaultTimeout(90_000);

const LIVE = (run: string) =>
  `C2 | kind: post-deploy | actor: verifier | host: hq | run: \`${run}\` | output: /var/proofs/live-out.txt | assert: The live check runs.`;
const TEXT = (run = "bun scripts/live.ts --out /var/proofs/live") =>
  `The app greets.\n\n## Acceptance criteria\nC1 | kind: pre-merge | assert: It greets.\n${LIVE(run)}`;
const STAGING = { secret_file: "/staging/sign-in", proof_tools: ["set-session"] };

/** The module under test, loaded here so a base without it fails by assertion. */
async function rehearsal() {
  const mod = await import("../../../src/pmv/rehearsal.ts").catch(() => null);
  expect(mod?.gateRehearsal).toBeDefined();
  if (mod === null) throw new Error("no rehearsal module");
  return mod;
}

type Rig = Awaited<ReturnType<typeof engineerRepo>>;

/** A card with a live check, its Engineer started and its script committed. */
async function liveCard(extra: Record<string, unknown> = {}): Promise<Rig> {
  const t = await engineerRepo();
  const path = join(t.repo.home, ".devd", "config.json");
  const config = JSON.parse(readFileSync(path, "utf8"));
  config.projects.p1.verifier_staging = STAGING;
  writeFileSync(path, JSON.stringify({ ...config, ...extra }));
  t.tracker.put("A-1", "Todo", "Greet", TEXT());
  await t.spawn("A-1");
  await t.commit("A-1", "scripts/live.ts", "console.log('live');\n", "Add the live script");
  return t;
}

const engineerEnv = (t: Rig) => {
  const row = t.db((s) => s.sessionsNamed("eng:A-1").at(-1));
  if (row === undefined) throw new Error("no Engineer");
  return { DEVD_SESSION_ID: row.session_id, DEVD_SESSION_SECRET: "test-secret" };
};

const review = (t: Rig) => t.cli(["review", "--card", "A-1"], t.worktree("A-1"), engineerEnv(t));
const events = (t: Rig, kind: string) => t.db((s) => s.eventsOfKind(kind));

/** Makes the secret of a session the shared test secret, as `spawn` does for an Engineer. */
function useTestSecret(t: Rig, id: string) {
  const raw = new Database(t.dbPath, { strict: true });
  raw.run("UPDATE sessions SET secret_hash = ? WHERE session_id = ?", [
    hashSessionSecret("test-secret"),
    id,
  ]);
  raw.close();
  t.runner.setSecret(id, "test-secret");
}

/** Stops the Engineer, as the tick does for its wait, and starts the rehearsal session as the tick does. */
async function startRehearsal(t: Rig) {
  expect((await t.cli(["stop", "eng:A-1"])).code).toBe(0);
  const started = await t.cli(["spawn", "engineer", "--card", "A-1", "--verifier", "--rehearse"]);
  expect(started.err).toBe("");
  expect(started.code).toBe(0);
  const row = t.db((s) => s.sessionsNamed("ver:A-1").at(-1));
  if (row === undefined) throw new Error("no rehearsal session");
  useTestSecret(t, row.session_id);
  return {
    id: row.session_id,
    env: { DEVD_SESSION_ID: row.session_id, DEVD_SESSION_SECRET: "test-secret" },
  };
}

function reportFile(body: unknown): string {
  const file = join(tempDir("rehearsal-report-"), "report.json");
  writeFileSync(file, typeof body === "string" ? body : JSON.stringify(body));
  return file;
}

const SETUP = {
  criteria: [
    {
      n: 2,
      verdict: "SETUP",
      evidence: "devd spawn refused",
      cause: "a verifier may not run devd spawn",
      untested: ["the key"],
    },
  ],
};
const CAN_RUN = {
  criteria: [{ n: 2, verdict: "CAN_RUN", evidence: "ran", reached_end: true, untested: [] }],
};

describe("the code review and a live check", () => {
  test("a live check with no rehearsal refuses the review, uses no round and asks once", async () => {
    await rehearsal();
    const t = await liveCard();
    const first = await review(t);
    expect(first.code).toBe(EXIT_RETRY);
    expect(first.out).toContain("rehearsal");
    expect(events(t, "rehearsal.requested")).toHaveLength(1);
    expect(t.db((s) => s.reviewVerdictsForCard("A-1"))).toHaveLength(0);
    const head = (await t.repo.git(["-C", t.worktree("A-1"), "rev-parse", "HEAD"])).trim();
    const pushed = await t.repo.git(["ls-remote", "origin", "refs/devd/rehearsal/A-1"]);
    expect(pushed).toContain(head);
    const waits = t.db((s) => s.getSession(engineerEnv(t).DEVD_SESSION_ID)?.wait_until);
    expect(waits).toBe("rehearsal:A-1");
    // A second call finds the open request and asks for none.
    expect((await review(t)).code).toBe(EXIT_RETRY);
    expect(events(t, "rehearsal.requested")).toHaveLength(1);
  });

  test("a card with no live check asks for no rehearsal and its review runs", async () => {
    await rehearsal();
    const t = await engineerRepo();
    await t.spawn("A-1");
    await t.commit("A-1", "greet.ts", "export const greet = 1;\n", "Add greet");
    await t.verify("A-1");
    const res = await review(t);
    expect(res.out).not.toContain("rehearsal");
    expect(events(t, "rehearsal.requested")).toHaveLength(0);
    expect(t.db((s) => s.reviewVerdictsForCard("A-1"))).toHaveLength(1);
  });

  test("SETUP resumes the Engineer with the cause and keeps the refusal; CAN_RUN lets the review start", async () => {
    await rehearsal();
    const t = await liveCard();
    await review(t);
    const session = await startRehearsal(t);
    // The rehearsal start writes no `verify.started` and its checkout is the pushed branch commit.
    expect(events(t, "verify.started")).toHaveLength(0);
    expect(events(t, "rehearsal.started")).toHaveLength(1);
    const spec = t.runner.specs.at(-1);
    expect(spec?.verifierStaging).toEqual(STAGING);
    const head = (await t.repo.git(["-C", t.worktree("A-1"), "rev-parse", "HEAD"])).trim();
    expect((await t.repo.git(["-C", spec?.cwd ?? "", "rev-parse", "HEAD"])).trim()).toBe(head);
    // A report that misses an entry is refused and stores nothing.
    const missing = await t.cli(
      ["pmv", "report", "--card", "A-1", "--file", reportFile({ criteria: [] })],
      t.repo.dir,
      session.env,
    );
    expect(missing.code).not.toBe(0);
    expect(events(t, "rehearsal.result")).toHaveLength(0);
    const done = await t.cli(["done", "--card", "A-1"], t.repo.dir, session.env);
    expect(done.code).not.toBe(0);
    expect(done.err).toContain("rehearsal session");
    const report = await t.cli(
      ["pmv", "report", "--card", "A-1", "--file", reportFile(SETUP)],
      t.repo.dir,
      session.env,
    );
    expect(report.err).toBe("");
    expect(report.code).toBe(0);
    // No pmv verdict is stored and the card does not move.
    expect(t.db((s) => s.eventsOfKind("pmv.verdict", "card.done"))).toHaveLength(0);
    const again = await review(t);
    expect(again.code).toBe(EXIT_RETRY);
    expect(again.out).toContain("a verifier may not run devd spawn");
    expect(events(t, "rehearsal.requested")).toHaveLength(1);
    // The script is corrected: a new rehearsal is asked for, and CAN_RUN lets the review start.
    await t.commit("A-1", "scripts/live.ts", "console.log('fixed');\n", "Correct the live script");
    await t.verify("A-1");
    expect((await review(t)).code).toBe(EXIT_RETRY);
    expect(events(t, "rehearsal.requested")).toHaveLength(2);
    const second = await startRehearsalAgain(t);
    expect(
      (
        await t.cli(
          ["pmv", "report", "--card", "A-1", "--file", reportFile(CAN_RUN)],
          t.repo.dir,
          second,
        )
      ).code,
    ).toBe(0);
    const reviewed = await review(t);
    expect(reviewed.out).not.toContain("rehearsal");
    expect(t.db((s) => s.reviewVerdictsForCard("A-1"))).toHaveLength(1);
  });
});

describe("a correction of a live check by its Engineer", () => {
  const edit = (t: Rig, card: string, text: string) =>
    t.cli(
      ["card", "edit", card, "--body-file", reportFile(text), "--project", "p1"],
      t.worktree("A-1"),
      engineerEnv(t),
    );

  test("an edit of run keeps the stage and the spec PASS, records both texts and ends the review PASS", async () => {
    const m = await rehearsal();
    const t = await liveCard();
    const key = await t.repo.key(t.worktree("A-1"));
    t.db((s) => storeReview(s, "A-1", key, "PASS"));
    expect(t.db((s) => s.reviewPassed("A-1", key.base, key.tree))).toBe(true);
    const next = TEXT("bun scripts/live.ts --out /var/proofs/other").replace(
      "/var/proofs/live-out.txt",
      "/var/proofs/o2.txt",
    );
    const res = await edit(t, "A-1", next);
    expect(res.err).toBe("");
    expect(res.code).toBe(0);
    expect(t.db((s) => s.specPassed("A-1"))).toBe(true);
    expect(t.tracker.descriptions.get("A-1")).toBe(next);
    const [fix] = events(t, "rehearsal.correction");
    expect(fix?.data.before).toContain("--out /var/proofs/live");
    expect(fix?.data.after).toContain("--out /var/proofs/other");
    expect(t.db((s) => s.reviewPassed("A-1", key.base, key.tree))).toBe(false);
    const notes = t.db((s) => m.reviewNotes(s, "A-1"));
    expect(notes).toContain("old:");
    expect(notes).toContain("--out /var/proofs/other");
  });

  test("an edit of assert, kind, actor, another part of the text or another card is refused", async () => {
    await rehearsal();
    const t = await liveCard();
    t.tracker.put("A-2", "Todo", "Wave", TEXT());
    const base = TEXT();
    const refused = [
      base.replace("The live check runs.", "The live check runs fast."),
      base.replace("kind: post-deploy | actor: verifier", "kind: post-deploy | actor: tick"),
      base.replace("C2 | kind: post-deploy", "C2 | kind: unit"),
      base.replace("The app greets.", "The app greets loudly."),
      base
        .replace("`bun scripts/live.ts --out /var/proofs/live`", "`true`")
        .replace("run: `true`", "run: ` `"),
    ];
    for (const text of refused) {
      const res = await edit(t, "A-1", text);
      expect(res.code).not.toBe(0);
      expect(t.tracker.descriptions.get("A-1")).toBe(base);
    }
    const other = await edit(t, "A-2", TEXT("bun scripts/other.ts"));
    expect(other.code).not.toBe(0);
    expect(events(t, "rehearsal.correction")).toHaveLength(0);
  });
});

/** A second rehearsal session for the same card: the first one ended. */
async function startRehearsalAgain(t: Rig) {
  const first = t.db((s) => s.sessionsNamed("ver:A-1").at(-1));
  if (first !== undefined) await t.cli(["stop", first.session_id]);
  await t.cli(["stop", "eng:A-1"]);
  const started = await t.cli(["spawn", "engineer", "--card", "A-1", "--verifier", "--rehearse"]);
  expect(started.err).toBe("");
  const row = t.db((s) => s.sessionsNamed("ver:A-1").at(-1));
  if (row === undefined) throw new Error("no rehearsal session");
  useTestSecret(t, row.session_id);
  return { DEVD_SESSION_ID: row.session_id, DEVD_SESSION_SECRET: "test-secret" };
}
