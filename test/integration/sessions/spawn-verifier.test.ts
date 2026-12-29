/**
 * `devd spawn engineer --verifier`: the verifier starts in the card's own worktree, on the
 * model of the verifier setting, with the verifier prompt, and it is the one session of the card.
 */
import { describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CardId } from "../../../src/core/ids.ts";
import { engineerRepo } from "../../helpers/engineer-repo.ts";
import { tagInstalledRelease } from "../../helpers/installed-release.ts";

setDefaultTimeout(90_000);

const CRIT =
  "\n\n## Acceptance criteria\nC1 | kind: unit | assert: A unit check.\nC2 | kind: post-deploy | actor: verifier | host: hq | output: /proofs/up.txt | assert: The service is up.";

/** The commit the card landed at: a real one, since a verifier checks it out; it is also the installed release. */
async function head(t: Awaited<ReturnType<typeof engineerRepo>>): Promise<string> {
  const commit = (await t.repo.git(["rev-parse", "HEAD"])).trim();
  await tagInstalledRelease(t.repo.dir, commit);
  return commit;
}
const STAGING = { secret_file: "/staging/sign-in", proof_tools: ["set-session", "read-log"] };

/** Records the landing of A-1 at the repo's HEAD, as a merged card has. */
async function land(t: Awaited<ReturnType<typeof engineerRepo>>): Promise<string> {
  const commit = await head(t);
  t.db((s) => s.appendEvent("card.landed", { card: "A-1", seq: 1, commit, repos: null }));
  return commit;
}

async function landedCard(verifierModel?: string, staging?: typeof STAGING) {
  // Loaded here and asserted, so a base without the setting fails by assertion.
  const settings = await import("../../../src/core/config.ts");
  expect("verifierModelOf" in settings).toBe(true);
  const t = await engineerRepo();
  if (verifierModel !== undefined || staging !== undefined) {
    const path = join(t.repo.home, ".devd", "config.json");
    const config = JSON.parse(readFileSync(path, "utf8"));
    config.verifier_model = verifierModel;
    config.projects.p1.verifier_staging = staging;
    writeFileSync(path, JSON.stringify(config));
  }
  t.tracker.put("A-1", "Todo", "T", `It runs.${CRIT}`);
  t.approveSpec("A-1");
  expect((await t.spawn("A-1")).code).toBe(0);
  expect((await t.cli(["stop", "eng:A-1"])).code).toBe(0);
  return t;
}

/** The builder prompt seam, loaded and asserted so a base without it fails by assertion. */
async function builderSeam() {
  const mod = await import("../../../src/sessions/spawn.ts");
  expect("firstPrompts" in mod).toBe(true);
  return mod.firstPrompts;
}

const verify = (t: Awaited<ReturnType<typeof landedCard>>) =>
  t.cli(["spawn", "engineer", "--card", "A-1", "--verifier", "--prompt", "Verify the card."]);

describe("devd spawn engineer --verifier", () => {
  test("an authenticated engineer cannot start a verifier", async () => {
    const t = await engineerRepo();
    await t.spawn("A-1");
    const engineer = t.db((s) => s.sessionsNamed("eng:A-1").at(-1));
    if (engineer === undefined) throw new Error("no engineer started");

    const argv = ["spawn", "engineer", "--card", "A-1", "--verifier"];
    const result = await t.cli(argv, t.repo.dir, {
      DEVD_SESSION_ID: engineer.session_id,
      DEVD_SESSION_SECRET: "test-secret",
    });
    expect(result.code).not.toBe(0);
    expect(result.err).toContain("only the owner, EM or the card's team lead may start a verifier");
    const invalid = await t.cli(argv, t.repo.dir, {
      DEVD_SESSION_ID: engineer.session_id,
      DEVD_SESSION_SECRET: "invalid",
    });
    expect(invalid.code).not.toBe(0);
    expect(invalid.err).toContain("DEVD_SESSION_SECRET does not match session");
    expect(t.runner.specs).toHaveLength(1);
  });

  test("the project grants staging to the engineer and landed verifier and re-reads it on resume", async () => {
    const t = await landedCard(undefined, STAGING);
    const SHA1 = await head(t);
    expect(t.runner.specs[0]?.verifierStaging).toEqual(STAGING);
    t.db((s) => s.appendEvent("card.landed", { card: "A-1", seq: 1, commit: SHA1, repos: null }));
    expect((await verify(t)).code).toBe(0);
    const spec = t.runner.specs.at(-1);
    expect(spec?.verifierStaging).toEqual(STAGING);
    expect(readFileSync(spec?.rolePromptFile ?? "", "utf8")).toContain(
      "Never print a secret, write it to a file or put it in a verdict",
    );
    const row = t.db((s) => s.sessionsNamed("ver:A-1").at(-1));
    if (row === undefined) throw new Error("no verifier started");
    expect((await t.cli(["stop", row.session_id])).code).toBe(0);
    const path = join(t.repo.home, ".devd", "config.json");
    const config = JSON.parse(readFileSync(path, "utf8"));
    const updated = { ...STAGING, secret_file: "/staging/rotated-sign-in" };
    config.projects.p1.verifier_staging = updated;
    writeFileSync(path, JSON.stringify(config));
    const resumed = await t.cli(["resume", row.session_id]);
    expect(resumed.err).toBe("");
    expect(resumed.code).toBe(0);
    expect(t.runner.resumes.at(-1)?.spec.verifierStaging).toEqual(updated);
  });

  test("a verifier cannot establish its own staging project for a shared repository", async () => {
    const t = await engineerRepo();
    const SHA1 = await head(t);
    const path = join(t.repo.home, ".devd", "config.json");
    const config = JSON.parse(readFileSync(path, "utf8"));
    config.projects.other = { ...config.projects.p1, verifier_staging: STAGING };
    writeFileSync(path, JSON.stringify(config));

    t.db((s) => s.appendEvent("card.landed", { card: "A-2", seq: 1, commit: SHA1, repos: null }));
    const start = await t.cli([
      "spawn",
      "engineer",
      "--card",
      "A-2",
      "--project",
      "other",
      "--verifier",
    ]);
    expect(start.code, start.err).toBe(0);
    expect(t.runner.specs.at(-1)?.verifierStaging).toBeUndefined();

    const verifier = t.db((s) => s.sessionsNamed("ver:A-2").at(-1));
    if (verifier === undefined) throw new Error("no verifier started");
    expect((await t.cli(["stop", verifier.session_id])).code).toBe(0);
    const resumed = await t.cli(["resume", verifier.session_id]);
    expect(resumed.code, resumed.err).toBe(0);
    expect(t.runner.resumes.at(-1)?.spec.verifierStaging).toBeUndefined();
  });

  test("a legacy verifier with an alternate lead's project stays keyless on resume", async () => {
    const t = await landedCard(undefined, STAGING);
    const SHA1 = await head(t);
    const path = join(t.repo.home, ".devd", "config.json");
    const config = JSON.parse(readFileSync(path, "utf8"));
    config.projects.other = {
      ...config.projects.p1,
      verifier_staging: { ...STAGING, secret_file: "/staging/other/sign-in" },
    };
    writeFileSync(path, JSON.stringify(config));
    t.db((s) => s.appendEvent("card.landed", { card: "A-1", seq: 1, commit: SHA1, repos: null }));

    const start = await t.cli([
      "spawn",
      "engineer",
      "--card",
      "A-1",
      "--project",
      "other",
      "--verifier",
    ]);
    expect(start.code, start.err).toBe(0);
    expect(t.runner.specs.at(-1)?.verifierStaging).toBeUndefined();
    const verifier = t.db((s) => s.sessionsNamed("ver:A-1").at(-1));
    if (verifier === undefined) throw new Error("no verifier started");
    expect(verifier.project).toBe("other");
    expect((await t.cli(["stop", verifier.session_id])).code).toBe(0);
    const resumed = await t.cli(["resume", verifier.session_id]);
    expect(resumed.code, resumed.err).toBe(0);
    expect(t.runner.resumes.at(-1)?.spec.verifierStaging).toBeUndefined();
    expect((await t.cli(["stop", verifier.session_id])).code).toBe(0);

    const proper = await t.cli([
      "spawn",
      "engineer",
      "--card",
      "A-1",
      "--project",
      "p1",
      "--verifier",
    ]);
    expect(proper.code, proper.err).toBe(0);
    expect(t.runner.specs.at(-1)?.verifierStaging).toEqual(STAGING);
  });

  test("a verifier that started before landing cannot establish the card's staging checkout", async () => {
    const t = await engineerRepo();
    const SHA1 = await head(t);
    const configPath = join(t.repo.home, ".devd", "config.json");
    const config = JSON.parse(readFileSync(configPath, "utf8"));
    const actualRepo = (await engineerRepo()).repo.dir;
    config.projects.other = { ...config.projects.p1, repo: actualRepo };
    config.projects.p1.verifier_staging = STAGING;
    writeFileSync(configPath, JSON.stringify(config));

    const spawn = () =>
      t.cli(["spawn", "engineer", "--card", "A-2", "--project", "p1", "--verifier"]);
    const early = await spawn();
    expect(early.code).not.toBe(0);
    expect(early.err).toContain("no landed commit to check out");
    expect(t.runner.specs).toHaveLength(0);

    const card = CardId.parse("A-2");
    t.db((s) => {
      expect(
        s.finishLanding({
          card_id: card,
          commit: SHA1,
          connection: "one",
          repo: actualRepo,
          merge_time: t.clock.now(),
          card_class: "1-3",
        }),
      ).toBe(true);
    });
    const later = await spawn();
    expect(later.code, later.err).toBe(0);
    expect(t.runner.specs.at(-1)?.verifierStaging).toBeUndefined();
  });

  test("the public verifier uses the landed checkout after the card text changes", async () => {
    const t = await engineerRepo();
    const SHA1 = await head(t);
    const configPath = join(t.repo.home, ".devd", "config.json");
    const config = JSON.parse(readFileSync(configPath, "utf8"));
    config.projects.p1.repos = {
      app: { path: t.repo.dir },
      docs: { path: join(t.repo.home, "docs") },
    };
    config.projects.p1.verifier_staging = STAGING;
    writeFileSync(configPath, JSON.stringify(config));
    const card = CardId.parse("A-2");
    t.db((s) => {
      s.finishLanding(
        {
          card_id: card,
          commit: SHA1,
          connection: "one",
          repo: t.repo.dir,
          merge_time: 1,
          card_class: "1-3",
        },
        { repo: t.repo.dir, project: "p1" },
      );
      s.insertSession({
        session_id: crypto.randomUUID(),
        name: "eng:A-2",
        card_id: card,
        role: "engineer",
        project: "p1",
        repo_key: "docs",
        machine: "hq",
        runtime: "fake",
        handle: "docs-attempt",
        cwd: t.repo.dir,
        status: "gone",
        started_at: 2,
      });
    });
    t.tracker.put(card, "In Review", "Edited card", `Repo: docs\nRepo: app${CRIT}`);
    const started = await t.cli([
      "spawn",
      "engineer",
      "--card",
      card,
      "--project",
      "p1",
      "--verifier",
      "--landing",
      "1",
    ]);
    expect(started.code, started.err).toBe(0);
    expect(t.runner.specs.at(-1)?.verifierStaging).toEqual(STAGING);
    expect(t.db((s) => s.newestEngineerSession(card)?.repo_key)).toBe("app");
  });

  test("starts in its own checkout of the landed commit with the verifier prompt and the default model", async () => {
    const t = await landedCard();
    const commit = await land(t);
    const engineer = t.runner.specs[0];
    const res = await verify(t);
    expect(res.err).toBe("");
    expect(res.code).toBe(0);
    const spec = t.runner.specs.at(-1);
    if (spec === undefined || engineer === undefined) throw new Error("no session started");
    expect(t.runner.specs).toHaveLength(2);
    expect(spec.cwd).toBe(join(t.repo.dir, ".devd", "verifier", "A-1-1"));
    expect(spec.cwd).not.toBe(engineer.cwd);
    expect(await t.repo.git(["-C", spec.cwd, "rev-parse", "HEAD"])).toBe(commit);
    expect(spec.rolePromptFile.endsWith("verifier.md")).toBe(true);
    expect(readFileSync(spec.rolePromptFile, "utf8")).toContain("You are the verifier session");
    expect(spec.target).toMatchObject({ role: "engineer", verifier: true });
    expect("model" in spec.target && spec.target.model).toBe("claude-sonnet-5-5");
    expect(t.db((s) => s.sessionsNamed("eng:A-1")).map((r) => r.verifier === true)).toEqual([
      false,
    ]);
    const rows = t.db((s) => s.sessionsNamed("ver:A-1"));
    expect(rows.map((r) => r.verifier === true)).toEqual([true]);
    expect(rows.at(-1)?.launch_model).toBe("claude-sonnet-5-5");
  });

  test("the model setting claude-haiku-5-5 runs the verifier on claude-haiku-5-5", async () => {
    const t = await landedCard("claude-haiku-5-5");
    await land(t);
    expect((await verify(t)).code).toBe(0);
    const spec = t.runner.specs.at(-1);
    expect(spec !== undefined && "model" in spec.target && spec.target.model).toBe(
      "claude-haiku-5-5",
    );
  });

  test("the card has one live session: a second verifier is refused", async () => {
    const t = await landedCard();
    await land(t);
    expect((await verify(t)).code).toBe(0);
    const again = await verify(t);
    expect(again.code).not.toBe(0);
    expect(t.runner.specs).toHaveLength(2);
  });

  test("the first message is the verifier message and holds no builder text", async () => {
    const t = await landedCard();
    const SHA1 = await head(t);
    t.db((s) => s.appendEvent("card.landed", { card: "A-1", seq: 1, commit: SHA1, repos: null }));
    expect((await verify(t)).code).toBe(0);
    const message = t.runner.specs.at(-1)?.firstMessage ?? "";
    expect(message).toContain("You are the verifier session");
    expect(message).toContain(SHA1);
    expect(message).toContain("The service is up.");
    expect(message).toContain("Proof path: /proofs/up.txt");
    expect(message).not.toContain("A unit check");
    expect(message).toContain("devd pmv report");
    expect(message).not.toContain("Start work on card");
    expect(message).not.toContain("devd ship");
    // The Engineer of the same card still gets the builder message.
    expect(t.runner.specs[0]?.firstMessage).toStartWith("Start work on card A-1.");
  });

  test("a card of two repos names both repos and both landed commits", async () => {
    const t = await landedCard();
    const other = await engineerRepo();
    const SHA1 = await head(t);
    const SHA2 = await head(other);
    const configPath = join(t.repo.home, ".devd", "config.json");
    const config = JSON.parse(readFileSync(configPath, "utf8"));
    config.projects.p1.repos = { alpha: { path: t.repo.dir }, beta: { path: other.repo.dir } };
    writeFileSync(configPath, JSON.stringify(config));
    t.db((s) =>
      s.appendEvent("card.landed", {
        card: "A-1",
        seq: 1,
        commit: SHA1,
        repos: [
          { repo_key: "alpha", commit_sha: SHA1 },
          { repo_key: "beta", commit_sha: SHA2 },
        ],
      }),
    );
    const started = await t.cli([
      "spawn",
      "engineer",
      "--card",
      "A-1",
      "--verifier",
      "--repo",
      "alpha",
      "--repo",
      "beta",
      "--prompt",
      "Verify the card.",
    ]);
    expect(started.code, started.err).toBe(0);
    const message = t.runner.specs.at(-1)?.firstMessage ?? "";
    expect(message).toContain(`repo alpha: ${SHA1}`);
    expect(message).toContain(`repo beta: ${SHA2}`);
  });

  test("the verifier path never calls the builder prompt function", async () => {
    const t = await landedCard();
    const SHA1 = await head(t);
    t.db((s) => s.appendEvent("card.landed", { card: "A-1", seq: 1, commit: SHA1, repos: null }));
    const builder = spyOn(await builderSeam(), "builder");
    try {
      // No --prompt: the builder text is what a missing prompt falls back to.
      const res = await t.cli(["spawn", "engineer", "--card", "A-1", "--verifier"]);
      expect(res.code).toBe(0);
      expect(builder).toHaveBeenCalledTimes(0);
      const message = t.runner.specs.at(-1)?.firstMessage ?? "";
      expect(message).toContain("devd pmv report");
      expect(message).not.toContain("Start work on card");
      expect(message).not.toContain("Card A-1: T");
    } finally {
      builder.mockRestore();
    }
  });

  test("the spy sees the builder prompt function on an Engineer start", async () => {
    const t = await engineerRepo();
    const builder = spyOn(await builderSeam(), "builder");
    try {
      expect((await t.spawn("A-1")).code).toBe(0);
      expect(builder).toHaveBeenCalledTimes(1);
    } finally {
      builder.mockRestore();
    }
  });
});
