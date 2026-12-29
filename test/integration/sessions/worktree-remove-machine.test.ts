import { Database } from "bun:sqlite";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { exec } from "../../helpers/cli.ts";
import { childEnv, tool } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

const MAIN = join(import.meta.dir, "../../../src/cli/main.ts");
// Each CLI call, with its few ssh and git children, ends in about a second; the deadline
// only cuts a hung child. The longest test makes 14 calls: 14 x 8 s = 112 s.
setDefaultTimeout(120_000);
const CALL_MS = 8_000;

type Fixture = {
  home: string;
  env: Record<string, string>;
  worker: string;
  clone: string;
  wt: string;
  sshLog: string;
  sshFail: string;
  cli: (args: string[]) => Promise<{ code: number | null; out: string; err: string }>;
  git: (cwd: string, args: string[]) => Promise<string>;
  rows: () => string[];
};

async function fixture(): Promise<Fixture> {
  const root = tempDir("worktree-remove-machine-");
  const home = join(root, "home");
  const devdHome = join(home, ".devd");
  const bin = join(root, "bin");
  const worker = join(root, "worker");
  for (const d of [devdHome, bin, worker]) mkdirSync(d, { recursive: true });
  writeFileSync(join(root, "key"), "k");
  writeFileSync(
    join(devdHome, "config.json"),
    JSON.stringify({
      claude_model: "claude-sonnet-5-5",
      machines: {
        hq: { slots: 1 },
        w1: { slots: 1, ssh: { host: "w1.example", user: "dev", key: join(root, "key") } },
      },
    }),
  );
  // The stub replaces only the ssh network hop: it logs the remote command and runs it here.
  const sshLog = join(root, "ssh.log");
  const sshFail = join(root, "ssh.fail");
  writeFileSync(
    join(bin, "ssh"),
    `#!/bin/sh
for last; do :; done
printf '%s\\n' "$last" >> '${sshLog}'
if [ -e '${sshFail}' ]; then echo 'ssh: connect refused' >&2; exit 255; fi
exec sh -c "$last"
`,
  );
  chmodSync(join(bin, "ssh"), 0o755);
  const env = childEnv(home, {
    PATH: `${bin}:${childEnv(home).PATH}`,
    DEVD_HOME: devdHome,
    HOME: home,
  });
  const git = async (cwd: string, args: string[]) => {
    const res = await exec({
      cmd: tool("git"),
      args: ["-C", cwd, ...args],
      purpose: "test: git fixture",
      timeoutMs: CALL_MS,
      env: childEnv(home, {
        PATH: env.PATH ?? "",
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@example.com",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@example.com",
      }),
    });
    if (res.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${res.stderr}`);
    return res.stdout;
  };
  const cli = async (args: string[]) => {
    const res = await exec({
      cmd: process.execPath,
      args: [MAIN, ...args],
      purpose: "test: devd worktree remove",
      timeoutMs: CALL_MS,
      cwd: home,
      env,
    });
    return { code: res.exitCode, out: res.stdout, err: res.stderr };
  };
  const origin = join(worker, "origin.git");
  const clone = join(worker, "r1");
  const wt = join(worker, "wt-MOX-1");
  await git(worker, ["init", "--bare", "-b", "main", origin]);
  await git(worker, ["clone", origin, clone]);
  await git(clone, ["commit", "--allow-empty", "-m", "base"]);
  await git(clone, ["push", "origin", "main"]);
  await git(clone, ["remote", "set-head", "origin", "main"]);
  await git(clone, ["worktree", "add", "-b", "MOX-1", wt, "main"]);
  // One list run creates the database; then the row is inserted.
  expect((await cli(["worktree", "list"])).code).toBe(0);
  const dbPath = join(devdHome, "devd.db");
  const insert = (card: string, machine: string, path: string, root: string) => {
    const db = new Database(dbPath);
    db.query(
      "INSERT INTO worktrees (card_id, machine, path, branch, created_at, clone_root) VALUES (?, ?, ?, ?, 1, ?)",
    ).run(card, machine, path, card, root);
    db.close();
  };
  insert("MOX-1", "w1", wt, clone);
  return {
    home,
    env,
    worker,
    clone,
    wt,
    sshLog,
    sshFail,
    cli,
    git,
    rows: () => {
      const db = new Database(dbPath, { readonly: true });
      const out = z
        .array(z.object({ k: z.string() }))
        .parse(db.query("SELECT card_id || '@' || machine AS k FROM worktrees").all());
      db.close();
      return out.map((r) => r.k);
    },
  };
}

const sshLines = (f: Fixture) => (existsSync(f.sshLog) ? readFileSync(f.sshLog, "utf8") : "");

describe("devd worktree remove --machine", () => {
  test("a clean worker worktree is removed, with git run through ssh", async () => {
    const f = await fixture();
    const before = await f.cli(["worktree", "remove", "MOX-1"]);
    expect(before.code).toBe(1);
    expect(before.err).toContain("card MOX-1 has no recorded worktree on hq");
    expect(sshLines(f)).toBe("");

    const res = await f.cli(["worktree", "remove", "MOX-1", "--machine", "w1"]);
    expect(res).toMatchObject({ code: 0, out: `removed ${f.wt} and branch MOX-1\n` });
    expect(existsSync(f.wt)).toBe(false);
    expect(await f.git(f.clone, ["branch"])).not.toContain("MOX-1");
    expect(f.rows()).toEqual([]);
    const log = sshLines(f);
    expect(log).toContain("'status' '--porcelain'");
    expect(log).toContain("'symbolic-ref' '--quiet' 'refs/remotes/origin/HEAD'");
    expect(log).toContain("'log' '--format=%h %s' 'refs/remotes/origin/main..refs/heads/MOX-1'");
    expect(log).toContain("'worktree' 'remove'");
  });

  test("a commit that is not on the default branch is refused and nothing changes", async () => {
    const f = await fixture();
    await f.git(f.wt, ["commit", "--allow-empty", "-m", "unpushed subject"]);
    const res = await f.cli(["worktree", "remove", "MOX-1", "--machine", "w1"]);
    expect(res.code).toBe(1);
    expect(res.err).toContain("refused");
    expect(res.err).toContain("w1");
    expect(res.err).toContain("unpushed subject");
    expect(existsSync(f.wt)).toBe(true);
    expect(await f.git(f.clone, ["branch"])).toContain("MOX-1");
    expect(f.rows()).toEqual(["MOX-1@w1"]);
    const log = sshLines(f);
    expect(log).toContain("'status' '--porcelain'");
    expect(log).toContain("'symbolic-ref'");
    expect(log).toContain("'refs/remotes/origin/main..refs/heads/MOX-1'");
    expect(log).not.toContain("'worktree' 'remove'");
    expect(log).not.toContain("'branch' '-D'");
  });

  test("a commit that only local main holds is still refused: the range starts at origin's copy", async () => {
    const f = await fixture();
    await f.git(f.wt, ["commit", "--allow-empty", "-m", "only on local main"]);
    await f.git(f.clone, ["merge", "--ff-only", "MOX-1"]);
    const res = await f.cli(["worktree", "remove", "MOX-1", "--machine", "w1"]);
    expect(res.code).toBe(1);
    expect(res.err).toContain("only on local main");
    expect(sshLines(f)).toContain("'refs/remotes/origin/main..refs/heads/MOX-1'");
    expect(existsSync(f.wt)).toBe(true);
    expect(f.rows()).toEqual(["MOX-1@w1"]);
  });

  test("an uncommitted change is refused, and --yes removes it", async () => {
    const f = await fixture();
    writeFileSync(join(f.wt, "scratch.txt"), "x");
    const refused = await f.cli(["worktree", "remove", "MOX-1", "--machine", "w1"]);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("1 uncommitted change(s)");
    expect(existsSync(f.wt)).toBe(true);
    expect(sshLines(f)).toContain("'status' '--porcelain'");
    expect(sshLines(f)).not.toContain("'worktree' 'remove'");

    const yes = await f.cli(["worktree", "remove", "MOX-1", "--machine", "w1", "--yes"]);
    expect(yes.code).toBe(0);
    expect(existsSync(f.wt)).toBe(false);
    expect(await f.git(f.clone, ["branch"])).not.toContain("MOX-1");
    expect(f.rows()).toEqual([]);
  });

  test("an unknown alias is a usage error and an unreachable worker changes nothing", async () => {
    const f = await fixture();
    const unknown = await f.cli(["worktree", "remove", "MOX-1", "--machine", "nosuch"]);
    expect(unknown.code).toBe(2);
    expect(unknown.err).toContain("nosuch");
    expect(unknown.err).toContain("w1");
    expect(sshLines(f)).toBe("");

    writeFileSync(f.sshFail, "");
    const down = await f.cli(["worktree", "remove", "MOX-1", "--machine", "w1"]);
    expect(down.code).toBe(1);
    expect(down.err).toContain("w1");
    expect(down.err).toContain("could not remove the worktree");
    expect(existsSync(f.wt)).toBe(true);
    expect(f.rows()).toEqual(["MOX-1@w1"]);
  });

  test("without --machine a local hq worktree is removed as before", async () => {
    const f = await fixture();
    const origin = join(f.worker, "origin.git");
    const local = join(f.home, "r2");
    const localWt = join(f.home, "wt-MOX-2");
    await f.git(f.home, ["clone", origin, local]);
    await f.git(local, ["worktree", "add", "-b", "MOX-2", localWt, "origin/main"]);
    const db = new Database(join(f.home, ".devd", "devd.db"));
    db.query(
      "INSERT INTO worktrees (card_id, machine, path, branch, created_at, clone_root) VALUES ('MOX-2', 'hq', ?, 'MOX-2', 1, ?)",
    ).run(localWt, local);
    db.close();
    const res = await f.cli(["worktree", "remove", "MOX-2"]);
    expect(res).toMatchObject({ code: 0, out: `removed ${localWt} and branch MOX-2\n` });
    expect(existsSync(localWt)).toBe(false);
    const other = await f.cli(["worktree", "remove", "MOX-1"]);
    expect(other.code).toBe(1);
    expect(other.err).toContain("card MOX-1 has no recorded worktree on hq");
    expect(sshLines(f)).toBe("");
  });
});
