/** The send sites of `devd release exec`: a run that finishes and a run that stops. */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { releaseCommand } from "../../../src/cli/release.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { GitRunnerFactory } from "../../../src/vcs/git.ts";
import { childEnv } from "../env.ts";
import { FakeSessionRunner } from "../fake-runner.ts";
import { tempDir } from "../tmp.ts";
import { addSession, type Ran, type Row, type Site } from "./kit.ts";

const USAGE = { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 };
const RECIPE_OK = ["prepare", "run", "deployed", "verified", "rollback"]
  .map((s) => `## ${s}\n\nMARK-${s}\n`)
  .join("\n");

const cloneGit =
  (recipe: string | null): GitRunnerFactory =>
  () =>
  async (req) => {
    if (req.args[0] === "clone") {
      const dest = String(req.args.at(-1));
      mkdirSync(join(dest, ".devd"), { recursive: true });
      if (recipe !== null) writeFileSync(join(dest, ".devd", "release.md"), recipe);
    }
    return ok({ exitCode: 0, stdout: req.args[0] === "remote" ? "url\n" : "", stderr: "" });
  };

/** Starts a release run of the EM's authority and executes it; the store holds the notice. */
async function execRun(recipe: string | null): Promise<Ran> {
  const repo = tempDir();
  mkdirSync(join(repo, ".devd"), { recursive: true });
  writeFileSync(
    join(repo, ".devd", "config.json"),
    JSON.stringify({
      lint: ["l"],
      test: ["t"],
      test_report: "r.xml",
      release: { mode: "ask", authority: "em" },
    }),
  );
  const home = tempDir();
  mkdirSync(join(home, ".devd"), { recursive: true });
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ claude_model: "m", projects: { p: { repo } } }),
  );
  const clock = new FakeClock(1_000);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  addSession(store, { n: 1, name: "em1", role: "em", project: "p" });
  const fake = new FakeSessionRunner(async () => ({ code: 0, out: "", err: "" }));
  fake.onceResult = ok({ value: { report: "MARK-OK" }, usage: USAGE });
  const never = () => {
    throw new Error("never reached");
  };
  const deps: CliDeps = {
    clock,
    env: childEnv(home, { DEVD_ROLE: "em" }),
    cwd: "/nonexistent",
    out: () => {},
    err: () => {},
    which: () => null,
    tracker: never,
    reviewer: never,
    verifyResults: storedVerifyResults,
    runner: fake.factory(),
    git: cloneGit(recipe),
    codeHost: never,
    readStdin: async () => "",
  };
  if ((await releaseCommand(["run", "--project", "p", "--commit", "c".repeat(40)], deps)) !== 0)
    throw new Error("release run failed");
  const id = String(store.eventsOfKind("release.started")[0]?.data.run);
  const after = store.maxMessageId();
  if ((await releaseCommand(["exec", id], deps)) !== 0) throw new Error("release exec failed");
  return { store, after };
}

const row = (kind: string, to: string, state: Row["state"] = "pending"): Row[] => [
  { kind, to, state },
];

export const RELEASE_SITES: Site[] = [
  {
    id: "cli/release.ts:finish:release-finished",
    rows: row("release-finished", "em"),
    run: () => execRun(RECIPE_OK),
  },
  {
    id: "cli/release.ts:stop:release-stopped",
    rows: row("release-stopped", "em"),
    run: () => execRun(null),
  },
];
