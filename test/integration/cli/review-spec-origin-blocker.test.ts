/**
 * The origin check reads the project's configured checkout, not the caller's folder, and a
 * refusal is one blocker that the tick closes when the tracked card text passes. Real git, a real
 * store, a real command; only the reviewer and the tracker are test doubles.
 */
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { originRefusal } from "../../../src/cli/spec-origin-check.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { blockerPass } from "../../../src/tick/blocker-pass.ts";
import type { TickCtx } from "../../../src/tick/pass.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { childEnv } from "../../helpers/env.ts";
import { FakeReviewer } from "../../helpers/fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { loose } from "../../helpers/loose.parser.ts";
import { tempDir } from "../../helpers/tmp.ts";

const USAGE = { input_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 1 };
const PASS = {
  verdict: "PASS",
  review_text: "VERDICT: PASS\nfine",
  untagged_slow_criteria: [],
  real_run_criteria: [],
  long_wait_criteria: [],
};

const run = gitRunner({
  clock: new FakeClock(1),
  logger: loose<Parameters<typeof gitRunner>[0]["logger"]>({ log: () => {} }),
  env: childEnv(tempDir(), {
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.com",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.com",
  }),
});

async function git(cwd: string, ...args: string[]): Promise<string> {
  // hygiene-allow real-deadline: a kill limit for a git command that ends at once.
  const r = await run({ cwd, args, timeoutMs: 5_000 });
  if (!r.ok || r.value.exitCode !== 0)
    throw new Error(`git ${args.join(" ")} failed: ${r.ok ? r.value.stderr : r.error}`);
  return r.value.stdout.trim();
}

/** An origin with one file, and a clone of it. */
async function repoWith(root: string, name: string, file: string) {
  const origin = join(root, `${name}-origin`);
  const clone = join(root, name);
  mkdirSync(join(origin, "src"), { recursive: true });
  writeFileSync(join(origin, "src", file), "x\n");
  await git(origin, "init", "-q", "-b", "main");
  await git(origin, "add", ".");
  await git(origin, "commit", "-q", "-m", "first");
  await git(root, "clone", "-q", origin, clone);
  return { origin, clone };
}

const card = (...cited: string[]) =>
  `# card\n\n## Where the code is\n\n${cited.map((c) => `\`${c}\``).join(", ")}\n\n## Open decisions\n\nnone\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: a\n\n## No real run\n\nThe test double of the reviewer is the closest feasible check.\n`;

test("the project's own checkout is read, a refusal opens one blocker, the tick closes it on the tracked text", async () => {
  const root = tempDir();
  const a = await repoWith(root, "a", "only-a.ts");
  const b = await repoWith(root, "b", "only-b.ts");
  const home = join(root, "home");
  mkdirSync(join(home, ".devd"), { recursive: true });
  const configPath = join(home, ".devd", "config.json");
  writeFileSync(
    configPath,
    JSON.stringify({
      connections: {
        one: {
          kind: "linear",
          workspace: "w",
          team: "A",
          api_key_env: "DEVD_TEST_KEY",
          states: { ready: "Todo", in_progress: "Doing", in_review: "Checking", done: "Done" },
        },
      },
      projects: { p: { repo: a.clone, connection: "one" } },
      // An install with a tech lead: the blocker is held by `tl:p`.
      machines: { a: { slots: 2, ssh: { host: "h", user: "u", key: "/k" }, repos: { p: ["/a"] } } },
    }),
  );
  const fake = new FakeTracker([
    { id: "backlog", name: "Backlog", type: "backlog" },
    { id: "todo", name: "Todo" },
    { id: "doing", name: "Doing" },
    { id: "checking", name: "Checking" },
    { id: "done", name: "Done" },
  ]);
  fake.put("A-1", "Backlog", "the card", card("src/only-a.ts"));
  const { factory } = fakeFactory({ one: fake });
  const reviewer = new FakeReviewer(() =>
    ok({ message: "VERDICT: PASS\nfine", usage: USAGE, structured: PASS }),
  );
  const clock = new FakeClock(1_000_000);
  let out = "";
  let err = "";
  const deps: CliDeps = {
    clock,
    env: { HOME: home, DEVD_TEST_KEY: "k" },
    // The caller stands in a checkout of another repo.
    cwd: b.clone,
    out: (t) => {
      out += t;
    },
    err: (t) => {
      err += t;
    },
    which: () => null,
    tracker: factory,
    reviewer: reviewer.factory(),
    verifyResults: storedVerifyResults,
    runner: () => {
      throw new Error("never");
    },
    git: gitRunner,
    codeHost: () => {
      throw new Error("never");
    },
    readStdin: async () => "",
  };
  const store = () => {
    const s = Store.open(join(home, ".devd", "devd.db"), clock);
    if (!s.ok) throw new Error("store");
    return s.value;
  };

  // A pass: the line names the configured checkout and the commit of its origin.
  const head = (await git(root, "ls-remote", a.origin, "HEAD")).split(/\s/)[0] ?? "";
  const first = await main(["review", "spec", "--card", "A-1", "--project", "p"], deps);
  expect([first, err]).toEqual([0, ""]);
  const line = out.split("\n").find((l) => l.startsWith("origin check:")) ?? "";
  const [, , key, path, commit] = line.split(" ");
  expect(key).toBe("p");
  expect(path).toBe(a.clone);
  expect(head.startsWith(commit ?? "x")).toBe(true);
  expect(reviewer.prompts).toHaveLength(1);

  // A card that cites a file origin lacks: exit 1, the file is named, one blocker, a card-edit remedy.
  fake.put("A-1", "Backlog", "the card", card("src/only-a.ts", "src/nope.ts"));
  out = "";
  err = "";
  expect(await main(["review", "spec", "--card", "A-1", "--project", "p"], deps)).toBe(1);
  expect(err).toContain("src/nope.ts");
  const opened = store();
  const rows = opened.listBlockers({ card: "A-1" });
  opened.close();
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    owner: "tl:p",
    state: "open",
    remedy_kind: "card-edit",
    deadline_at: 1_000_000 + 30 * 60_000,
  });
  expect(rows[0]?.remedy).toContain("src/nope.ts");
  expect(out).toContain("origin check: p");

  const ctxFor = (s: Store): TickCtx =>
    loose<TickCtx>({
      store: s,
      life: { clock },
      config: (() => {
        const c = loadConfig(configPath);
        if (!c.ok) throw new Error("config");
        return c.value;
      })(),
      seams: {
        originCheck: (_card: string, project: string, text: string) =>
          originRefusal({ ...deps, out: () => {} }, loadedConfig(configPath), home, text, project),
      },
      env: {},
      failed: false,
      tally: { errors: 0 },
    });
  const pass = async () => {
    const s = store();
    try {
      await blockerPass(ctxFor(s));
      return s.listBlockers({ card: "A-1", all: true });
    } finally {
      s.close();
    }
  };

  // The stored text still cites the missing file: a pass leaves the blocker open, and a tracked
  // edit that adds a line and keeps the citation leaves it open too.
  expect((await pass())[0]?.state).toBe("open");
  const body = join(root, "body.md");
  writeFileSync(body, `${card("src/only-a.ts", "src/nope.ts")}\nOne more line.\n`);
  expect(await main(["card", "edit", "A-1", "--project", "p", "--body-file", body], deps)).toBe(0);
  expect((await pass())[0]?.state).toBe("open");

  // The file leaves the tracked text: the tick's rerun closes it, with the fact.
  writeFileSync(body, `${card("src/only-a.ts")}\nOne more line.\n`);
  expect(await main(["card", "edit", "A-1", "--project", "p", "--body-file", body], deps)).toBe(0);
  const closed = (await pass())[0];
  expect(closed).toMatchObject({ state: "closed", closing_fact: "check passes" });
}, 60_000);

function loadedConfig(path: string) {
  const c = loadConfig(path);
  if (!c.ok) throw new Error("config");
  return c.value;
}
