/** The removal check: a Decided entry that removes something cites the commit that added it. */
import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeReviewer } from "../../helpers/fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { GitRepo } from "../../helpers/git-repo.ts";
import { tempDir } from "../../helpers/tmp.ts";

const USAGE = { input_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 1 };
const PASS = {
  verdict: "PASS",
  review_text: "VERDICT: PASS\nfine",
  untagged_slow_criteria: [],
  real_run_criteria: [],
  long_wait_criteria: [],
};
const SUBJECT_A = "Add guardX to the pause path";
const SUBJECT_B = "Call guardX twice";

/** An origin with commit A (adds guardX) and commit B (changes it), and a clone of it. */
async function scratch() {
  const origin = await GitRepo.create({ "src/pause.ts": "export const a = 1;\n" });
  origin.write("src/pause.ts", "export const a = 1;\nguardX();\n");
  await origin.git([
    "commit",
    "-q",
    "-a",
    "-m",
    SUBJECT_A,
    "-m",
    "The guard stops a double pause.",
  ]);
  const a = await origin.git(["rev-parse", "HEAD"]);
  origin.write("src/pause.ts", "export const a = 1;\nguardX();\nguardX();\n");
  await origin.git(["commit", "-q", "-a", "-m", SUBJECT_B]);
  const b = await origin.git(["rev-parse", "HEAD"]);
  const home = tempDir();
  const clone = join(home, "clone");
  await origin.git(["clone", "-q", origin.dir, clone]);
  return { home, clone, a, b };
}

const entry = (topic: string, reason: string) =>
  `D1 | scope: src/pause.ts | topic: ${topic} | reason: ${reason}`;

const card = (decided: string) =>
  `# card\n\n## Decided\n\n${decided}\n\n## Open decisions\n\nnone\n\n## Where the code is\n\n\`src/pause.ts\` (\`a\`)\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: a\n\n## No real run\n\nThe test double of the reviewer is the closest feasible check.\n`;

type Ids = { readonly a: string; readonly b: string };
type Setup = { readonly state?: string; readonly gitFor?: CliDeps["git"] };

async function world(make: (ids: Ids) => string, setup: Setup = {}) {
  const s = await scratch();
  mkdirSync(join(s.home, ".devd"), { recursive: true });
  writeFileSync(
    join(s.home, ".devd", "config.json"),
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
      projects: { p: { repo: s.clone, connection: "one" } },
    }),
  );
  const fake = new FakeTracker([
    { id: "backlog", name: "Backlog", type: "backlog" },
    { id: "todo", name: "Todo" },
    { id: "doing", name: "Doing" },
    { id: "checking", name: "Checking" },
    { id: "done", name: "Done" },
  ]);
  fake.put("A-1", setup.state ?? "Backlog", "the card", make(s));
  const { factory } = fakeFactory({ one: fake });
  const reviewer = new FakeReviewer(() =>
    ok({ message: "VERDICT: PASS\nfine", usage: USAGE, structured: PASS }),
  );
  const clock = new FakeClock(1_000_000);
  const log = { err: "", out: "" };
  const deps: CliDeps = {
    clock,
    env: { HOME: s.home, DEVD_TEST_KEY: "k" },
    cwd: s.clone,
    out: (t) => {
      log.out += t;
    },
    err: (t) => {
      log.err += t;
    },
    which: () => null,
    tracker: factory,
    reviewer: reviewer.factory(),
    verifyResults: storedVerifyResults,
    runner: () => {
      throw new Error("never");
    },
    git: setup.gitFor ?? gitRunner,
    codeHost: () => {
      throw new Error("never");
    },
    readStdin: async () => "",
  };
  return { ...s, deps, reviewer, log, clock };
}
type World = Awaited<ReturnType<typeof world>>;

function blockers(w: World) {
  const st = Store.open(join(w.home, ".devd", "devd.db"), w.clock);
  if (!st.ok) throw new Error("store");
  const list = st.value.listBlockers({ card: "A-1" });
  st.value.close();
  return list;
}

const REVIEW = ["review", "spec", "--card", "A-1", "--project", "p"];

async function check(make: (ids: Ids) => string, setup: Setup = {}) {
  const w = await world(make, setup);
  const status = await main(REVIEW, w.deps);
  return { w, status, err: w.log.err, reviews: w.reviewer.prompts.length };
}

const KEPT = "kept-by: the tick still guards the pause";
const removes =
  (reason: (ids: Ids) => string, topic = "removes `guardX`") =>
  (ids: Ids) =>
    card(entry(topic, reason(ids)));

test("each wrongly cited or kept-less removal is refused naming commit A, with no model call", async () => {
  const mod = await import("../../../src/cli/spec-removal-check.ts").catch(() => null);
  expect(mod?.removalCheck).toBeDefined();
  const cases: [(i: Ids) => string, string][] = [
    [(i) => `why | added-by: ${i.b.slice(0, 7)} | ${KEPT}`, "does not hold the commit"],
    [(i) => `why | added-by: ${i.a.slice(0, 7)}`, "no `kept-by:`"],
    [(i) => `why | added-by: ${i.a.slice(0, 7)} | kept-by: `, "no `kept-by:`"],
  ];
  for (const [reason, problem] of cases) {
    const r = await check(removes(reason));
    expect(r.err).toContain(problem);
    expect(r.err).toContain(SUBJECT_A);
    expect(r.err).toContain(r.w.a);
    expect([r.status, r.reviews]).toEqual([1, 0]);
  }
});

test("an entry with no backticked name is refused as missing a name", async () => {
  const r = await check(removes(() => `why | added-by: none | ${KEPT}`, "removes the guard"));
  expect(r.err).toContain("missing name");
  expect([r.status, r.reviews]).toEqual([1, 0]);
});

test("the first 7 characters of A and a kept-by text pass, and the prompt holds the fact", async () => {
  const r = await check(removes((i) => `why | added-by: ${i.a.slice(0, 7)} | ${KEPT}`));
  expect([r.status, r.reviews]).toEqual([0, 1]);
  const prompt = r.w.reviewer.prompts[0] ?? "";
  const lines = prompt.split("\n").filter((l) => l.includes(`cites commit ${r.w.a}`));
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain("Fact from the git history");
  expect(lines[0]).toContain(SUBJECT_A);
  expect(lines[0]).toContain("The guard stops a double pause.");
});

test("a name with no history takes none; none for a name that has history is refused", async () => {
  const mod = await import("../../../src/cli/spec-removal-check.ts").catch(() => null);
  expect(mod?.removalCheck).toBeDefined();
  const w = await world(() => "");
  const config = JSON.parse(readFileSync(join(w.home, ".devd", "config.json"), "utf8"));
  const run = async (name: string) => {
    const text = card(entry(`removes \`${name}\``, `why | added-by: none | ${KEPT}`));
    return mod?.removalCheck(w.deps, config, join(w.home, ".devd"), text, "p");
  };
  expect((await run("noSuchName"))?.refusal).toBeNull();
  const wrong = await run("guardX");
  expect(wrong?.refusal?.detail ?? "").toContain("added-by is none");
  expect(wrong?.refusal?.detail ?? "").toContain(SUBJECT_A);
});

test("an entry that adds a gate is never checked", async () => {
  const r = await check(removes(() => "why", "adds a gate for `guardX`"));
  expect([r.status, r.reviews]).toEqual([0, 1]);
});

test("six names in one entry are refused", async () => {
  const names = "`n1` `n2` `n3` `n4` `n5` `n6`";
  const r = await check(removes(() => `why | added-by: none | ${KEPT}`, `removes ${names}`));
  expect(r.err).toContain("at most 5");
  expect([r.status, r.reviews]).toEqual([1, 0]);
});

test("a git call that runs past the limit refuses the draft and names the timeout", async () => {
  const slow: CliDeps["git"] = (d) => {
    const real = gitRunner(d);
    return async (req) =>
      req.args[0] === "log" ? { ok: false, error: "git log timed out after 10000 ms" } : real(req);
  };
  const r = await check(
    removes((i) => `why | added-by: ${i.a.slice(0, 7)} | ${KEPT}`),
    {
      gitFor: slow,
    },
  );
  expect(r.err).toContain("timed out");
  expect([r.status, r.reviews]).toEqual([1, 0]);
});

test("a refusal opens one blocker, the same draft again opens no second one", async () => {
  const w = await world(removes(() => `why`));
  expect(await main(REVIEW, w.deps)).toBe(1);
  expect(await main(REVIEW, w.deps)).toBe(1);
  const list = blockers(w);
  expect(list).toHaveLength(1);
  expect(list[0]?.cause).toBe("spec-review.removal");
  expect(w.reviewer.prompts).toHaveLength(0);
});

test("a done card is not checked", async () => {
  const r = await check(
    removes(() => `why`),
    { state: "Done" },
  );
  expect([r.status, r.reviews, blockers(r.w).length]).toEqual([0, 1, 0]);
});

test("with evidence scope bound (no origin check) the same refusal holds", async () => {
  const w = await world(removes(() => `why`));
  const mod = await import("../../../src/cli/review-spec.ts").catch(() => null);
  expect(mod?.checkedHistory).toBeDefined();
  const st = Store.open(join(w.home, ".devd", "devd.db"), w.clock);
  if (!st.ok) throw new Error("store");
  const text = card(entry("removes `guardX`", `why`));
  const config = JSON.parse(readFileSync(join(w.home, ".devd", "config.json"), "utf8"));
  const run = () =>
    mod?.checkedHistory(st.value, config, join(w.home, ".devd"), w.deps, "A-1", text, {
      project: "p",
      originToo: false,
    });
  expect(await run()).toBeNull();
  expect(await run()).toBeNull();
  const list = st.value.listBlockers({ card: "A-1" });
  st.value.close();
  expect(list).toHaveLength(1);
  expect(w.reviewer.prompts).toHaveLength(0);
});

test("a repo that cannot be fetched refuses the entry instead of passing it with no history", async () => {
  const mod = await import("../../../src/cli/spec-removal-check.ts").catch(() => null);
  expect(mod?.removalCheck).toBeDefined();
  const failing: CliDeps["git"] = (d) => {
    const real = gitRunner(d);
    return async (req) =>
      req.args[0] === "fetch" ? { ok: false, error: "fetch failed" } : real(req);
  };
  const w = await world(() => "", { gitFor: failing });
  const config = JSON.parse(readFileSync(join(w.home, ".devd", "config.json"), "utf8"));
  const text = card(entry("removes `guardX`", `why | added-by: none | ${KEPT}`));
  const r = await mod?.removalCheck(w.deps, config, join(w.home, ".devd"), text, "p");
  expect(r?.refusal?.detail ?? "").toContain("fetch failed");
});

test("the 10 s limit is one deadline for the whole entry: each lookup gets what is left", async () => {
  const limits: number[] = [];
  const clockOf: { now?: FakeClock } = {};
  const metered: CliDeps["git"] = (d) => {
    const real = gitRunner(d);
    return async (req) => {
      if (req.args[0] === "log") {
        limits.push(req.timeoutMs);
        clockOf.now?.advance(4000);
      }
      return real(req);
    };
  };
  const w = await world(() => "", { gitFor: metered });
  clockOf.now = w.clock;
  const mod = await import("../../../src/cli/spec-removal-check.ts").catch(() => null);
  expect(mod?.removalCheck).toBeDefined();
  const config = JSON.parse(readFileSync(join(w.home, ".devd", "config.json"), "utf8"));
  const text = card(entry("removes `n1` `n2` `n3`", `why | added-by: none | ${KEPT}`));
  const r = await mod?.removalCheck(w.deps, config, join(w.home, ".devd"), text, "p");
  expect(limits.length).toBeGreaterThanOrEqual(3);
  expect(limits[1]).toBeLessThan(limits[0] ?? 0);
  expect(limits[2]).toBeLessThan(limits[1] ?? 0);
  expect(r?.refusal).toBeNull();
});
