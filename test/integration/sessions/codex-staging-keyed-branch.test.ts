import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  exportCodexStaging,
  openCodexShipCheckout,
  prepareCodexStaging,
  publishCodexStaging,
} from "../../../src/sessions/codex/staging.ts";
import { exec } from "../../helpers/cli.ts";
import { childEnv, realDeps } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ident = ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid"];

async function fixture() {
  const root = tempDir();
  const env = childEnv(root);
  const git = async (...args: string[]) => {
    const output = await exec({
      cmd: "git",
      args,
      cwd: root,
      env,
      // hygiene-allow real-deadline: the bound only guards a real Git subprocess.
      timeoutMs: 5000,
      purpose: "keyed branch fixture",
    });
    if (output.exitCode !== 0) throw new Error(output.stderr);
    return output.stdout.trim();
  };
  const source = join(root, "source");
  await git("init", "-b", "main", source);
  writeFileSync(join(source, "file"), "old\n");
  await git("-C", source, "add", "--", "file");
  await git("-C", source, ...ident, "commit", "-m", "Initial file");
  await git("init", "--bare", join(root, "origin.git"));
  await git("-C", source, "remote", "add", "origin", join(root, "origin.git"));
  await git("-C", source, "update-ref", "refs/remotes/origin/main", "HEAD");
  mkdirSync(join(source, ".devd"));
  writeFileSync(join(source, ".devd", "config.json"), "{}");
  return { root, env, git, source, deps: realDeps(env) };
}

async function worktreeOn(f: Awaited<ReturnType<typeof fixture>>, name: string, branch: string) {
  const dir = join(f.root, name);
  await f.git("-C", f.source, "worktree", "add", "-b", branch, dir);
  return dir;
}

test.each(["lower-workspace_AGX-1466", "devd/old-id"])(
  "a worktree on %s is staged, published and prepared for shipping",
  async (branch) => {
    const f = await fixture();
    const worktree = await worktreeOn(f, "assignment", branch);
    const staged = await prepareCodexStaging(worktree, join(f.root, "staging"), f.deps, f.env);
    expect(staged.ok).toBe(true);
    if (!staged.ok) return;
    expect(staged.value.branch).toBe(branch);
    const privateGit = ["--git-dir", staged.value.directory, "--work-tree", worktree];
    writeFileSync(join(worktree, "file"), "new\n");
    await f.git(...privateGit, "add", "--", "file");
    await f.git(...privateGit, ...ident, "commit", "-m", "Update file");
    const head = await f.git(...privateGit, "rev-parse", "HEAD");
    const bundle = join(f.root, "handoff.bundle");
    const exported = await exportCodexStaging(worktree, staged.value, bundle, f.deps, f.env);
    expect(exported).toEqual({ ok: true, value: head });
    expect(await publishCodexStaging(worktree, staged.value, bundle, head, f.deps, f.env)).toEqual({
      ok: true,
      value: head,
    });
    const checkout = await openCodexShipCheckout(
      f.source,
      staged.value,
      head,
      readFileSync(bundle),
      f.deps,
      f.env,
      "main",
    );
    expect(checkout.ok).toBe(true);
    if (checkout.ok) await checkout.value.cleanup();
  },
);

test.each(["main", "feature/x"])("a worktree on %s is refused at each step", async (branch) => {
  const f = await fixture();
  const worktree = branch === "main" ? f.source : await worktreeOn(f, "assignment", branch);
  const base = await f.git("-C", worktree, "rev-parse", "HEAD");
  writeFileSync(join(worktree, "file"), "new\n");
  await f.git("-C", worktree, "add", "--", "file");
  await f.git("-C", worktree, ...ident, "commit", "-m", "Update file");
  const head = await f.git("-C", worktree, "rev-parse", "HEAD");
  const bundle = join(f.root, "handoff.bundle");
  await f.git("-C", worktree, "bundle", "create", bundle, `${base}..${branch}`);
  const assignment = { head: base, branch };
  expect((await prepareCodexStaging(worktree, join(f.root, "staging"), f.deps, f.env)).ok).toBe(
    false,
  );
  expect((await publishCodexStaging(worktree, assignment, bundle, head, f.deps, f.env)).ok).toBe(
    false,
  );
  const ship = await openCodexShipCheckout(
    f.source,
    assignment,
    head,
    readFileSync(bundle),
    f.deps,
    f.env,
    "main",
  );
  expect(ship).toEqual({ ok: false, error: "invalid Codex shipping assignment" });
  if (ship.ok) await ship.value.cleanup();
});

test("a detached head is refused", async () => {
  const f = await fixture();
  const worktree = join(f.root, "detached");
  await f.git("-C", f.source, "worktree", "add", "--detach", worktree);
  expect((await prepareCodexStaging(worktree, join(f.root, "staging"), f.deps, f.env)).ok).toBe(
    false,
  );
});
