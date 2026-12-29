/**
 * scripts/disk-cleanup.sh and a landing that has no PASS yet: the card's worktree stays while
 * its card is open and goes once the landing is settled or the card is closed.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { exec, REPO_ROOT } from "../../helpers/cli.ts";
import { childEnv, withPath } from "../../helpers/env.ts";
import { gitIn } from "../../helpers/git-in.ts";
import { tempDir } from "../../helpers/tmp.ts";

const SCRIPT = join(REPO_ROOT, "scripts/disk-cleanup.sh");
const NOW = Date.UTC(2026, 10, 20, 12, 0, 0) / 1000;
const LANDED = NOW - 7200;
const SETTLED_USAGE = {
  input_tokens: 0,
  cache_read_tokens: 0,
  cache_creation_tokens: 0,
  output_tokens: 0,
};
const sha4 = (c: string) => c.repeat(40);
const CARDS: readonly string[] = ["K-1", "K-2", "K-3", "K-4"];

/** An HQ home with the store of the four cards, a marked clean old worktree for each, and the open list. */
async function settledRig(open: readonly string[]) {
  const root = tempDir();
  const home = join(root, "home");
  const bin = join(root, "bin");
  const proc = join(root, "proc");
  for (const d of [join(home, ".devd"), bin, proc, join(root, "tmproot"), join(root, "state")])
    mkdirSync(d, { recursive: true });
  const repo = join(home, "proj");
  writeFileSync(join(home, ".devd/config.json"), JSON.stringify({ projects: { p1: { repo } } }));
  writeFileSync(
    join(bin, "devd"),
    `#!/bin/sh
if [ "$*" = "card list --json --project p1" ]; then echo '${JSON.stringify(open.map((id) => ({ id })))}'; exit 0; fi
exit 2
`,
    { mode: 0o755 },
  );
  // A running daemon with no container and no image.
  writeFileSync(join(bin, "docker"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  mkdirSync(join(proc, "50"));
  writeFileSync(join(proc, "50/status"), "Name:\tsvc\nState:\tS (sleeping)\nUid:\t1\t1\n");
  writeFileSync(join(proc, "50/cmdline"), "/usr/sbin/svc\0");
  mkdirSync(repo, { recursive: true });
  await gitIn(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "a.txt"), "a\n");
  await gitIn(repo, "add", ".");
  const old = `@${NOW - 100_000} +0000`;
  await exec({
    cmd: "git",
    args: ["-C", repo, "commit", "-q", "-m", "init"],
    purpose: "test: old fixture commit",
    // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires, so it does not decide the result.
    timeoutMs: 20_000,
    env: childEnv(repo, {
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@t",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@t",
      GIT_AUTHOR_DATE: old,
      GIT_COMMITTER_DATE: old,
    }),
  });
  const paths: Record<string, string> = {};
  for (const card of CARDS) {
    const path = join(repo, ".devd/worktrees", card);
    mkdirSync(join(repo, ".devd/worktrees"), { recursive: true });
    await gitIn(repo, "worktree", "add", "-q", "-b", `devd/${card}`, path, "main");
    const admin = await gitIn(path, "rev-parse", "--absolute-git-dir");
    writeFileSync(join(admin, "devd-origin"), `owner=${card}\n`);
    paths[card] = path;
  }
  const clock = new FakeClock(LANDED * 1000);
  const opened = Store.open(join(home, ".devd/devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const land = (card: string, commit: string) =>
    store.recordLandingEvent(CardId.parse(card), "c", commit, { repo: "r" });
  const verdict = (card: string, commit: string, v: "PASS" | "FAIL") =>
    store.recordPmvVerdict(
      {
        card_id: CardId.parse(card),
        commit_sha: commit,
        verdict: v,
        criteria: JSON.stringify([{ n: 1, verdict: v, evidence: "e" }]),
      },
      SETTLED_USAGE,
    );
  land("K-1", sha4("1"));
  land("K-2", sha4("2"));
  verdict("K-2", sha4("2"), "FAIL");
  land("K-3", sha4("3"));
  verdict("K-3", sha4("3"), "PASS");
  land("K-4", sha4("4"));
  verdict("K-4", sha4("4"), "PASS");
  land("K-4", sha4("5"));
  store.close();
  const run = async () => {
    const res = await exec({
      cmd: "bash",
      args: [SCRIPT, "--apply"],
      purpose: "test: run the disk cleanup",
      // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires, so it does not decide the result.
      timeoutMs: 30_000,
      env: childEnv(home, {
        HOME: home,
        DEVD_CLEANUP_CONFIG: join(home, ".devd/config.json"),
        PATH: withPath(bin),
        DEVD_CLEANUP_NOW: String(NOW),
        DEVD_CLEANUP_PROC: proc,
        DEVD_CLEANUP_TMPROOT: join(root, "tmproot"),
        DEVD_CLEANUP_FREE_BYTES: String(10 ** 15),
      }),
    });
    const log = join(home, ".devd/disk-cleanup.log");
    return { code: res.exitCode, log: existsSync(log) ? readFileSync(log, "utf8") : "" };
  };
  const decision = (log: string, path: string) =>
    log.split("\n").find((l) => l.includes(`path=${path} `)) ?? "";
  return { paths, run, decision };
}

describe("scripts/disk-cleanup.sh and unsettled landings", () => {
  test("an open card with a PASS goes as landed; the three others stay as open", async () => {
    const r = await settledRig(CARDS);
    const res = await r.run();
    expect(res.code).toBe(0);
    expect(existsSync(r.paths["K-3"] ?? "")).toBe(false);
    expect(r.decision(res.log, r.paths["K-3"] ?? "")).toContain("reason=card\\ landed");
    for (const card of ["K-1", "K-2", "K-4"]) {
      const path = r.paths[card] ?? "";
      expect(existsSync(path)).toBe(true);
      expect(r.decision(res.log, path)).toContain("decision=hold");
      expect(r.decision(res.log, path)).toContain("reason=its\\ card\\ is\\ open");
    }
  });

  test("a closed card with an unsettled landing is removed by the closed-card rule", async () => {
    const r = await settledRig(["K-1", "K-3", "K-4"]);
    const res = await r.run();
    expect(res.code).toBe(0);
    const path = r.paths["K-2"] ?? "";
    expect(existsSync(path)).toBe(false);
    expect(r.decision(res.log, path)).toContain("decision=removed");
    expect(r.decision(res.log, path)).not.toContain("card\\ landed");
  });
});
