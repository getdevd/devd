import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { VERSION } from "../../../src/core/version.ts";
import type { SessionError, SessionRef, SessionSpec } from "../../../src/sessions/runner.ts";
import { sessionName } from "../../../src/sessions/runner.ts";
import { startHere } from "../../../src/sessions/spawn.ts";
import { GitRepo } from "../../helpers/git-repo.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { tempDir } from "../../helpers/tmp.ts";

const blobKey = (text: string): string => createHash("sha256").update(text).digest("hex");

const CARD = LinearId.parse("A-1");
const DESCRIPTION =
  "## Goal\n\nDo it.\n\n## Acceptance criteria\n\nC1 | kind: pre-merge | assert: first\nC2 | kind: pre-merge | assert: second\n\n## Files\n\nx\n";
const CRITERIA = "C1 | kind: pre-merge | assert: first\nC2 | kind: pre-merge | assert: second";

/** The role texts as they sit in the repo, read here and not through the code under test. */
const ENGINEER_MD = readFileSync(join(REPO_ROOT, "roles", "engineer.md"), "utf8");
const AUTONOMY_MD = readFileSync(join(REPO_ROOT, "roles", "autonomy.md"), "utf8");

class StartRunner extends StubRunner {
  readonly specs: SessionSpec[] = [];
  /** The role prompt file as it was when the launcher received it. */
  readonly prompts: string[] = [];
  /** Runs when the launcher is called: after the manifest capture, before delivery. */
  beforeDeliver: () => void = () => {};

  override async start(spec?: SessionSpec): Promise<Result<SessionRef, SessionError>> {
    if (spec === undefined) return err({ kind: "start-failed", detail: "no spec" });
    this.beforeDeliver();
    this.specs.push(spec);
    this.prompts.push(readFileSync(spec.rolePromptFile, "utf8"));
    const sessionId = `00000000-0000-4000-8000-${String(this.specs.length).padStart(12, "0")}`;
    this.status_.set(sessionId, "running");
    return ok({ sessionId, name: sessionName(spec.target), runtime: "stub", handle: sessionId });
  }
  segmentSettings() {
    return { model: "claude-test", effort: "high" };
  }
  async messages() {
    return ok(null);
  }
}

async function setup() {
  const git = await GitRepo.create({ "a.txt": "a" });
  const repo = git.dir;
  const wt = join(repo, ".devd", "worktrees", CARD);
  await git.git(["worktree", "add", "-q", "-b", `devd/${CARD}`, wt]);
  mkdirSync(join(wt, ".devd"), { recursive: true });
  writeFileSync(join(wt, ".devd", "setup-done"), "");
  const clock = new SupervisedClock(5_000);
  const dbPath = join(tempDir(), "devd.db");
  const opened = Store.open(dbPath, clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  // A base without the manifest fails here by assertion.
  expect(typeof store.runManifestsOf).toBe("function");
  const logger = new MemoryLogger(clock);
  const runner = new StartRunner();
  const rolesDir = join(tempDir(), "roles");
  const saveCard = (title: string, description: string, savedAt: number) =>
    store.saveCardText({
      card_id: CARD,
      connection: "c",
      title,
      description,
      saved_at: savedAt,
    });
  saveCard("Old title", DESCRIPTION, 1);
  const deps = { store, runner, clock, logger, lockDir: tempDir(), rolesDir };
  const spawn = (prompt?: string) =>
    startHere(
      {
        target: { role: "engineer", card: CARD },
        prompt,
        brief: "BRIEF",
        cwd: repo,
        env: {},
        repo: null,
      },
      deps,
      null,
    );
  const baseSha = async () => git.git(["rev-parse", "HEAD"]);
  return {
    store,
    runner,
    spawn,
    logger,
    rolesDir,
    saveCard,
    baseSha,
    raw: new Database(dbPath, { strict: true }),
  };
}

describe("run manifest", () => {
  test("a spawn stores the card, the delivered message and the role files, unchanged by later edits", async () => {
    const t = await setup();
    // The card is edited after the manifest is captured and before the launcher gets the message.
    t.runner.beforeDeliver = () => t.saveCard("New title", "changed", 2);
    expect((await t.spawn("extra")).ok).toBe(true);
    const delivered = t.runner.specs[0]?.firstMessage;
    expect(delivered).toBe("extra\n\nBRIEF");
    // The role files on disk are edited, then removed.
    writeFileSync(join(t.rolesDir, "engineer.md"), "edited");
    rmSync(t.rolesDir, { recursive: true, force: true });
    const [m] = t.store.runManifestsOf(CARD);
    expect(m).toMatchObject({
      card_id: CARD,
      card_title: "Old title",
      card_description: DESCRIPTION,
      acceptance_criteria: CRITERIA,
      base_sha: await t.baseSha(),
      model: "claude-test",
      effort: "high",
      first_message: "extra\n\nBRIEF",
      devd_version: VERSION,
    });
    expect(m?.first_message).toBe(delivered ?? "");
    // Independent expected keys and bytes, and the prompt the launcher read.
    expect(m?.blobs).toEqual({
      "engineer.md": blobKey(ENGINEER_MD),
      "autonomy.md": blobKey(AUTONOMY_MD),
    });
    expect(t.store.getRoleBlob(blobKey(ENGINEER_MD))).toBe(ENGINEER_MD);
    expect(t.store.getRoleBlob(blobKey(AUTONOMY_MD))).toBe(AUTONOMY_MD);
    expect(t.runner.prompts[0]).toBe(`${ENGINEER_MD}\n${AUTONOMY_MD}`);
    expect(t.store.isReplayable(m?.run_id ?? "")).toBe(true);
  });

  test("two spawns write two manifests, each found by its run id", async () => {
    const t = await setup();
    await t.spawn("one");
    const [first] = t.store.runManifestsOf(CARD);
    const expectedFirst = {
      card_id: CARD,
      card_title: "Old title",
      card_description: DESCRIPTION,
      acceptance_criteria: CRITERIA,
      base_sha: await t.baseSha(),
      model: "claude-test",
      effort: "high",
      first_message: "one\n\nBRIEF",
      devd_version: VERSION,
    };
    expect(first).toMatchObject(expectedFirst);
    t.raw.run("UPDATE sessions SET status = 'gone'");
    t.saveCard("Second", "d", 3);
    await t.spawn("two");
    const all = t.store.runManifestsOf(CARD);
    expect(all).toHaveLength(2);
    expect(new Set(all.map((m) => m.run_id)).size).toBe(2);
    expect(first).toBeDefined();
    expect(all[0]).toEqual(first);
    expect(t.store.getRunManifest(first?.run_id ?? "")).toMatchObject(expectedFirst);
    const second = t.store.getRunManifest(all[1]?.run_id ?? "");
    expect(second).toMatchObject({
      card_id: CARD,
      card_title: "Second",
      card_description: "d",
      first_message: "two\n\nBRIEF",
    });
  });

  for (const table of ["run_manifests", "role_blobs"]) {
    test(`a failed write on ${table} leaves the spawn as it was, with no manifest row`, async () => {
      const good = await setup();
      const goodResult = await good.spawn("p");
      const t = await setup();
      t.raw.run(
        `CREATE TRIGGER fail BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'forced'); END`,
      );
      const res = await t.spawn("p");
      expect(res).toEqual(goodResult);
      // The paths and times differ by environment; every other column is compared.
      const rows = (s: Store) => s.listSessions().map((r) => ({ ...r, cwd: "", started_at: 0 }));
      expect(rows(t.store)).toEqual(rows(good.store));
      expect(rows(t.store)).toHaveLength(1);
      expect(t.runner.specs[0]?.firstMessage).toBe(good.runner.specs[0]?.firstMessage ?? "");
      for (const n of ["run_manifests", "role_blobs", "run_manifest_blobs"]) {
        expect(t.raw.query(`SELECT * FROM ${n}`).all()).toEqual([]);
      }
      const logged = t.logger.lines.filter(
        (l) => l.kind === "message" && l.level === "warn" && l.text.includes("run manifest"),
      );
      expect(logged).toHaveLength(1);
      expect(JSON.stringify(logged)).toContain(CARD);
      expect(JSON.stringify(logged)).toContain("forced");
    });
  }
});
