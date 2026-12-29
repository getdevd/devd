/** A verifier of a post-deploy card moves to the release tag only in the release repository. */
import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { type SessionSpec, sessionName } from "../../../src/sessions/runner.ts";
import { type SpawnDeps, spawnSession } from "../../../src/sessions/spawn.ts";
import { exec } from "../../helpers/cli.ts";
import { childEnv, tool } from "../../helpers/env.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const CARD = LinearId.parse("C-1");
const HTTPS = "https://github.com/acme/devd.git";
const SSH = "git@github.com:acme/devd.git";
const OTHER = "https://github.com/acme/shop.git";

/** Runs git in `dir` and returns its trimmed output. */
async function git(dir: string, ...args: string[]): Promise<string> {
  const res = await exec({
    cmd: tool("git"),
    args: ["-C", dir, ...args],
    purpose: "test: build a repository fixture",
    // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires, so it does not decide the result.
    timeoutMs: 20_000,
    env: childEnv(dir, {
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
    }),
  });
  if (res.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${res.stderr}`);
  return res.stdout.trim();
}

/** A repo with the landed commit, then a later commit that holds it; v1.0.0 sits on the later one. */
async function makeRepo(origin: string, tagged: boolean) {
  const dir = tempDir();
  await git(dir, "init", "-q", "-b", "main");
  writeFileSync(join(dir, "a.txt"), "1\n");
  await git(dir, "add", ".");
  await git(dir, "commit", "-q", "-m", "landed");
  const landed = await git(dir, "rev-parse", "HEAD");
  writeFileSync(join(dir, "a.txt"), "2\n");
  await git(dir, "commit", "-q", "-am", "later");
  const release = await git(dir, "rev-parse", "HEAD");
  if (tagged) await git(dir, "tag", "v1.0.0");
  await git(dir, "remote", "add", "origin", origin);
  // A fetch of a made-up origin must fail at once and never reach the network.
  await git(dir, "config", "core.sshCommand", "false");
  return { dir, landed, release };
}

async function start(
  repo: { dir: string; landed: string },
  releaseRepo: { env?: string; config?: string },
) {
  const clock = new FakeClock(5_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.recordMerge({
    card_id: CardId.parse("C-1"),
    repo: repo.dir,
    merge_time: 1,
    card_class: "1-3",
  });
  store.recordLandingEvent(CardId.parse("C-1"), "c", repo.landed, null);
  store.saveCardText({
    card_id: CARD,
    connection: "c",
    title: "T",
    description: `## Acceptance criteria\n\nC1 | kind: post-deploy | actor: verifier | host: hq | output: ${join(tempDir(), "o.txt")} | assert: Check.\n   host: hq\n   run: true\n   pass: ok\n`,
    saved_at: 1,
  });
  const runner = new StubRunner();
  const specs: SessionSpec[] = [];
  runner.start = async (spec) => {
    if (spec === undefined) throw new Error("no spec");
    specs.push(spec);
    const sessionId = spec.sessionId ?? crypto.randomUUID();
    return ok({ sessionId, name: sessionName(spec.target), runtime: "claude", handle: sessionId });
  };
  const deps: SpawnDeps = {
    store,
    runner,
    clock,
    logger: new MemoryLogger(clock),
    lockDir: tempDir(),
    rolesDir: tempDir(),
    releaseRepo,
    exec: async () =>
      ok({
        pid: 1,
        exitCode: 0,
        signal: null,
        timedOut: false,
        stdout: "1.0.0\nbuilt: x\n",
        stderr: "",
        truncated: false,
        durationMs: 1,
      }),
  };
  const res = await spawnSession(
    {
      target: { role: "engineer", card: CARD, verifier: true },
      prompt: "go",
      cwd: repo.dir,
      env: {},
      repo: repo.dir,
      project: "p1",
      machine: "hq",
    },
    deps,
  );
  return { res, head: specs[0] === undefined ? "" : await git(specs[0].cwd, "rev-parse", "HEAD") };
}

describe("the commit of a verifier checkout in another repository", () => {
  test("an origin that is not the release repository keeps the landed commit", async () => {
    const repo = await makeRepo(OTHER, false);
    const w = await start(repo, { config: "acme/devd" });
    expect(w.res.ok).toBe(true);
    expect(w.head).toBe(repo.landed);
  });

  test("the release repository moves to the release tag, in its HTTPS form", async () => {
    const repo = await makeRepo(HTTPS, true);
    const w = await start(repo, { config: "acme/devd" });
    expect(w.res.ok).toBe(true);
    expect(w.head).toBe(repo.release);
    expect(repo.release).not.toBe(repo.landed);
  });

  test("the release repository moves to the release tag, in its SSH form", async () => {
    const repo = await makeRepo(SSH, true);
    const w = await start(repo, { config: "ACME/devd" });
    expect(w.res.ok).toBe(true);
    expect(w.head).toBe(repo.release);
  });

  test("the release repository with no tag is refused", async () => {
    const repo = await makeRepo(SSH, false);
    const w = await start(repo, { config: "acme/devd" });
    expect(w.res.ok).toBe(false);
    expect(JSON.stringify(w.res)).toContain("has no tag");
  });

  test("DEVD_RELEASE_REPO wins over release.repo", async () => {
    const repo = await makeRepo(OTHER, true);
    const a = await start(repo, { env: "acme/shop", config: "acme/devd" });
    expect(a.head).toBe(repo.release);
    const b = await start(repo, { env: "acme/other", config: "acme/shop" });
    expect(b.head).toBe(repo.landed);
  });

  test("with no release repository set, the landed commit is kept", async () => {
    const repo = await makeRepo(HTTPS, true);
    const w = await start(repo, {});
    expect(w.res.ok).toBe(true);
    expect(w.head).toBe(repo.landed);
  });
});
