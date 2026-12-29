/** The sandboxed pre-start check sees the remote default branch only, and leaves nothing behind. */
import { expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { Store } from "../../../src/core/store.ts";
import { preflightAdmits } from "../../../src/tick/preflight.ts";
import { childEnv, realDeps, withPath } from "../../helpers/env.ts";
import { GitRepo } from "../../helpers/git-repo.ts";
import { tempDir } from "../../helpers/tmp.ts";

const Settings = z.object({
  filesystem: z.object({ allowWrite: z.array(z.string()) }),
  network: z.object({ allowedDomains: z.array(z.string()) }),
});

/** A pass on macOS with a stand-in `srt` that logs its settings and runs the command it is given. */
function pass(repo: GitRepo, platform = "darwin") {
  const bin = join(tempDir(), "bin");
  mkdirSync(bin, { recursive: true });
  const log = join(tempDir(), "settings.json");
  writeFileSync(join(bin, "srt"), `#!/bin/sh\ncat "$2" >${log}\nshift 3\nexec "$@"\n`);
  chmodSync(join(bin, "srt"), 0o755);
  const home = tempDir();
  const clock = realDeps({}).clock;
  const store = Store.open(join(home, "devd.db"), clock);
  if (!store.ok) throw new Error("store");
  const ctx = {
    env: childEnv(home, { PATH: withPath(bin) }),
    store: store.value,
    life: { clock },
    preflightSeams: { platform },
    tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    failed: false,
    tally: {
      rows: 0,
      acted: 0,
      flags: 0,
      notices: 0,
      errors: 0,
      errorEvents: 0,
      unreachable: [],
      flagKeys: [],
    },
  };
  return {
    log,
    events: (kind: string) => store.value.eventsOfKind(kind),
    admits: (run: string, sandbox: boolean) =>
      preflightAdmits(
        ctx,
        "p",
        repo.dir,
        "MOX-9",
        `## Acceptance criteria\n\nC1 | kind: pre-merge | run: \`${run}\` | assert: x\n`,
        1,
        0,
        15_000,
        { kit: null, ...(sandbox ? { sandbox: { allowedHosts: ["extra.example"] } } : {}) },
      ),
    dir: () => String(store.value.eventsOfKind("preflight.started")[0]?.data.dir),
  };
}

test("the run sees the remote default branch, not the local work, and removes its checkout", async () => {
  const repo = await GitRepo.create({ "a.txt": "remote\n" });
  await repo.git(["update-ref", "refs/remotes/origin/main", "HEAD"]);
  const modules = join(repo.dir, "node_modules", "pkg");
  mkdirSync(modules, { recursive: true });
  writeFileSync(join(modules, "index.js"), "packed\n");
  repo.write("a.txt", "local\n");
  await repo.commitAll("local default");
  await repo.git(["checkout", "-q", "-b", "feature"]);
  repo.write("a.txt", "feature\n");
  await repo.commitAll("feature");
  repo.write("a.txt", "uncommitted\n");

  const p = pass(repo);
  expect(
    await p.admits("cat a.txt; ls -A; cat node_modules/pkg/index.js; test -f nope", true),
  ).toBe(true);
  const dir = p.dir();
  const out = readFileSync(join(dir, "1-0.out"), "utf8").split("\n");
  expect(out[0]).toBe("remote");
  expect(out).not.toContain(".git");
  expect(out).toContain("packed");
  expect(existsSync(join(dir, "done"))).toBe(true);
  expect(existsSync(join(dir, "checkout"))).toBe(false);
  expect(readdirSync(modules)).toEqual(["index.js"]);
  expect(readFileSync(join(modules, "index.js"), "utf8")).toBe("packed\n");
});

test("srt gets the checkout, a temp folder and the caches as write roots, and the hosts", async () => {
  const repo = await GitRepo.create({ "a.txt": "remote\n" });
  await repo.git(["update-ref", "refs/remotes/origin/main", "HEAD"]);
  const p = pass(repo);
  await p.admits("test -f nope", true);
  const dir = p.dir();
  expect(existsSync(p.log)).toBe(true);
  const parsed = Settings.parse(JSON.parse(readFileSync(p.log, "utf8")));
  const home = homedir();
  // No `engineer_writable` path and not the repo: the writes stay in the disposable folders.
  expect(parsed.filesystem.allowWrite).toEqual([
    join(dir, "checkout"),
    join(dir, "tmp"),
    join(home, ".bun", "install", "cache"),
    join(home, ".npm"),
    join(home, ".cache"),
    join(home, "Library", "Caches"),
  ]);
  expect(parsed.network.allowedDomains).toContain("registry.npmjs.org");
  expect(parsed.network.allowedDomains).toContain("extra.example");
});

test("a committed node_modules entry does not stop the run; the installed packages replace it", async () => {
  const repo = await GitRepo.create({
    "a.txt": "remote\n",
    "node_modules/pkg/index.js": "archived\n",
  });
  await repo.git(["update-ref", "refs/remotes/origin/main", "HEAD"]);
  const p = pass(repo);
  // The check passes, so the pass has nothing left to wait for.
  expect(await p.admits("cat node_modules/pkg/index.js", true)).toBe(false);
  expect(p.events("tick.error")).toHaveLength(0);
  expect(readFileSync(join(p.dir(), "1-0.out"), "utf8")).toBe("archived\n");
});

test("with no remote default branch the run does not start and the error names the archive", async () => {
  const repo = await GitRepo.create({ "a.txt": "remote\n" });
  const p = pass(repo);
  expect(await p.admits("test -f nope", true)).toBe(false);
  expect(p.events("preflight.started")).toHaveLength(0);
  expect(String(p.events("tick.error")[0]?.data.error)).toContain("archive");
});

test("with no sandbox setting the run goes through no srt", async () => {
  const repo = await GitRepo.create({ "a.txt": "remote\n" });
  const p = pass(repo);
  expect(await p.admits("test -f nope", false)).toBe(true);
  expect(readFileSync(join(p.dir(), "run.sh"), "utf8")).not.toContain("srt");
  expect(existsSync(p.log)).toBe(false);
});
