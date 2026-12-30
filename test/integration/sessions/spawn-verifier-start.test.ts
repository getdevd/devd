/**
 * `devd spawn engineer --verifier` by hand records the `verify.started` event of the newest
 * landing, so the verifier's own report is accepted.
 */
import { expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import { main } from "../../../src/cli/router.ts";
import { CardId } from "../../../src/core/ids.ts";
import { engineerRepo } from "../../helpers/engineer-repo.ts";
import { tagInstalledRelease } from "../../helpers/installed-release.ts";

setDefaultTimeout(90_000);

const CRIT =
  "\n\n## Acceptance criteria\nC1 | kind: post-deploy | actor: verifier | host: hq | output: /var/proofs/out.txt | assert: The service is up.";

/** Two real commits of the repo, the second a child of the first, for a verifier to check out. */
async function twoCommits(t: Awaited<ReturnType<typeof engineerRepo>>) {
  const old = (await t.repo.git(["rev-parse", "HEAD"])).trim();
  const next = (await t.repo.git(["commit-tree", "HEAD^{tree}", "-p", old, "-m", "landed"])).trim();
  await tagInstalledRelease(t.repo.dir, next);
  return { OLD: old, NEW: next };
}

test("a hand-started verifier records one start for the newest landing and may report", async () => {
  const t = await engineerRepo();
  const { OLD, NEW } = await twoCommits(t);
  t.tracker.put("A-1", "Todo", "T", `It runs.${CRIT}`);
  t.approveSpec("A-1");
  expect((await t.spawn("A-1")).code).toBe(0);
  expect((await t.cli(["stop", "eng:A-1"])).code).toBe(0);
  t.db((s) => {
    s.appendEvent("card.landed", { card: "A-1", seq: 1, commit: OLD, repos: null });
    s.appendEvent("card.landed", { card: "A-1", seq: 2, commit: NEW, repos: null });
  });
  const res = await t.cli(["spawn", "engineer", "--card", "A-1", "--verifier"]);
  expect(res.err).toBe("");
  expect(res.code).toBe(0);
  const session = t.db((s) => s.sessionsNamed("ver:A-1"))[0];
  if (session === undefined) throw new Error("no verifier session");
  const starts = t.db((s) => s.cardEventsOfKind("A-1", "verify.started"));
  expect(starts).toHaveLength(1);
  expect(starts[0]?.data).toMatchObject({
    card: "A-1",
    commit: NEW,
    seq: 2,
    round: 1,
    session: session.session_id,
  });
  expect(t.db((s) => s.verifierRefusal(session.session_id, "A-1", NEW))).toBeNull();
});

test("--landing binds the start to that landing, and an unknown landing is refused", async () => {
  const t = await engineerRepo();
  const { OLD, NEW } = await twoCommits(t);
  t.tracker.put("A-1", "Todo", "T", `It runs.${CRIT}`);
  t.approveSpec("A-1");
  expect((await t.spawn("A-1")).code).toBe(0);
  expect((await t.cli(["stop", "eng:A-1"])).code).toBe(0);
  t.db((s) => {
    s.appendEvent("card.landed", { card: "A-1", seq: 1, commit: OLD, repos: null });
    s.appendEvent("card.landed", { card: "A-1", seq: 2, commit: NEW, repos: null });
  });
  const unknown = await t.cli([
    "spawn",
    "engineer",
    "--card",
    "A-1",
    "--verifier",
    "--landing",
    "9",
  ]);
  expect(unknown.code).not.toBe(0);
  expect(t.db((s) => s.cardEventsOfKind("A-1", "verify.started"))).toHaveLength(0);
  const args = ["spawn", "engineer", "--card", "A-1", "--verifier", "--landing", "1"];
  const stale = await t.cli([...args, "--expect-landing-commit", OLD]);
  expect(stale.err).toContain("verifier landing changed before reservation");
  expect(t.db((s) => s.cardEventsOfKind("A-1", "verify.started"))).toHaveLength(0);
  const res = await t.cli(args);
  expect(res.err).toBe("");
  expect(res.code).toBe(0);
  const starts = t.db((s) => s.cardEventsOfKind("A-1", "verify.started"));
  expect(starts).toHaveLength(1);
  expect(starts[0]?.data).toMatchObject({ commit: OLD, seq: 1 });
  expect(t.runner.specs.at(-1)?.firstMessage).toContain(OLD);
});

test("a local run waits for deployment and closes after its actual verifier reports", async () => {
  const t = await engineerRepo();
  const { OLD, NEW } = await twoCommits(t);
  const card = "A-1";
  t.tracker.put(card, "Todo", "T", `It runs.${CRIT}`);
  t.approveSpec(card);
  const configPath = join(t.repo.dir, ".devd", "config.json");
  const config = JSON.parse(await Bun.file(configPath).text());
  await Bun.write(
    configPath,
    JSON.stringify({
      ...config,
      pmv_environment: {
        name: "staging",
        base_url: "https://stage.example",
        version_path: "/version",
      },
    }),
  );
  const launched = await t.cli(["run", card, "--project", "p1"]);
  expect(launched).toMatchObject({ code: 0, err: "" });
  expect({ launched, sessions: t.db((s) => s.sessionsNamed("eng:A-1")) }).toMatchObject({
    sessions: [{ project: "p1", machine: "hq" }],
  });
  await t.runner.drain();
  t.db((s) => {
    s.recordLandingEvent(CardId.parse(card), "one", NEW, null);
    s.recordPmvVerdict(
      { card_id: CardId.parse(card), commit_sha: NEW, verdict: "FAIL", criteria: "[]" },
      { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0 },
    );
    t.clock.advance(1);
    s.appendEvent("verify.reopened", { card, reason: "verify again", by: "owner" });
  });
  t.tracker.put(card, "In Review", "T", `It runs.${CRIT}`);

  const run = async (deployed: string) => {
    const captured = t.depsOf();
    const code = await main(["run", card, "--project", "p1"], {
      ...captured.deps,
      tick: { seams: { httpGet: async () => ({ status: 200, body: deployed }) } },
    });
    return { code, err: captured.err() };
  };

  await run(OLD);
  // The project has no deploy command: the wait is a deferral, not a card error.
  expect(t.db((s) => s.cardEventsOfKind(card, "tick.deferral").at(-1)?.data.error)).toContain(
    "environment does not show",
  );
  expect(t.db((s) => s.cardEventsOfKind(card, "verify.started"))).toHaveLength(0);
  expect(await run(NEW)).toEqual({ code: 0, err: "" });
  await t.runner.drain();
  const verifier = t.db((s) => s.sessionsNamed("ver:A-1").at(-1));
  if (verifier === undefined) throw new Error("no verifier launched by run");
  const report = join(t.repo.home, "verdict.json");
  await Bun.write(
    report,
    JSON.stringify({
      criteria: [{ n: 1, verdict: "PASS", evidence: "fixture", command: "cmd", output: "out" }],
    }),
  );
  t.clock.advance(1);

  const reported = await t.cli(["pmv", "report", "--card", card, "--file", report], verifier.cwd, {
    DEVD_SESSION_ID: verifier.session_id,
    DEVD_SESSION_SECRET: t.runner.secretOf(verifier.session_id),
    DEVD_ROLE: "engineer",
    DEVD_CARD: card,
    DEVD_PROJECT: "p1",
  });
  expect(reported).toMatchObject({ code: 0, err: "" });
  expect(await run(NEW)).toEqual({ code: 0, err: "" });
  expect(t.tracker.cards.get(card)?.state.name).toBe("Done");
});
