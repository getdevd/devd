import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { groomReview, symptomRefusal } from "../../../src/cli/review-spec.ts";
import { originCheck } from "../../../src/cli/spec-origin-check.ts";
import {
  describeGateCriterionProblem,
  gateCriterionCheck,
} from "../../../src/core/card-sections.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { CardRef, LinearId } from "../../../src/core/ids.ts";
import { formatRefusal } from "../../../src/core/refusal.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { WriterInput } from "../../../src/tick/groom-state.ts";
import { editRefusal, sha256 } from "../../../src/tick/groom-state.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { fakeNameGit } from "../../helpers/fake-name-git.ts";
import { FakeSpecReviewer } from "../../helpers/fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { groomRig } from "../../helpers/groom-rig.ts";
import { seedSpecState } from "../../helpers/spec-pass.ts";
import { tempDir } from "../../helpers/tmp.ts";

const OK_BODY =
  "## What\nKeep it working.\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: works\n";

function world(body: string, breakStore = false) {
  const home = tempDir();
  const clock = new FakeClock(1000);
  mkdirSync(join(home, ".devd"));
  const raw = {
    connections: {
      one: {
        kind: "linear",
        workspace: "w",
        team: "A",
        api_key_env: "TEST_KEY",
        states: { ready: "Todo", in_progress: "Doing", in_review: "Review", done: "Done" },
      },
    },
    projects: { p: { repo: "/r/o/r", connection: "one" } },
    spec: { rounds: 5 },
  };
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(raw));
  const config = Config.parse(raw);
  const tracker = new FakeTracker([
    { id: "todo", name: "Todo" },
    { id: "backlog", name: "Backlog", type: "backlog" },
  ]);
  tracker.put("A-1", "Backlog", "Card", body);
  const { factory } = fakeFactory({ one: tracker });
  const errors: string[] = [];
  const reviewer = new FakeSpecReviewer(() => ok({ message: "VERDICT: PASS", usage: null }));
  const deps: CliDeps = {
    clock,
    env: { HOME: home, TEST_KEY: "test" },
    cwd: home,
    out: () => {},
    err: (t) => errors.push(t),
    which: () => null,
    tracker: factory,
    reviewer: reviewer.factory(),
    verifyResults: storedVerifyResults,
    git: gitRunner,
    runner: () => {
      throw new Error("no session launch");
    },
    codeHost: () => {
      throw new Error("no shipping");
    },
    readStdin: async () => "",
  };
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error("cannot open test store");
  const store = opened.value;
  // The review opens its own store at <home>/devd.db: a folder there cannot be opened.
  const brokenHome = join(home, "broken");
  mkdirSync(join(brokenHome, "devd.db"), { recursive: true });
  const review = () =>
    groomReview({
      card: LinearId.parse("A-1"),
      project: "p",
      config,
      home: breakStore ? brokenHome : join(home, ".devd"),
      shell: deps,
      store,
    });
  return { store, review, reviewer, errors };
}

const SYMPTOM_BAD =
  "## What\nKeep it working.\n\nClass of failure: a count\n\n## Symptom\n\nquery: `SELECT 1`\ntoday: 3\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: works\n";
const BAD_RECORD = "## What\nKeep it working.\n\n## Acceptance criteria\n\nC1 | works somehow\n";
const GATE_BAD =
  "## What\nKeep it working.\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: the gate stays under 300 s\n";
const REPO_BAD = OK_BODY.replace("## Acc", "Repo: not-a-repo-of-this-project\n\n## Acc");

test("a symptom query with a fault gives a failed review with the full refusal", async () => {
  const w = world(SYMPTOM_BAD);
  const r = await w.review();
  expect(r.kind).toBe("FAIL");
  if (r.kind !== "FAIL") return;
  expect(r.findings).toContain("$now");
  expect(r.sha).toBe(sha256(SYMPTOM_BAD));
  expect(w.reviewer.prompts).toHaveLength(0);
});

test("a gate criterion refusal gives a failed review", async () => {
  const w = world(GATE_BAD);
  const r = await w.review();
  expect(r.kind).toBe("FAIL");
  if (r.kind === "FAIL") expect(r.findings).toContain("spec-gate-criterion");
});

test("a repo line that origin refuses gives a failed review that is not cut", async () => {
  const w = world(REPO_BAD);
  const r = await w.review();
  expect(r.kind).toBe("FAIL");
  if (r.kind === "FAIL") expect(r.sha).toBe(sha256(REPO_BAD));
});

test("an unchanged text gives a failed review with the last stored finding", async () => {
  const w = world(OK_BODY);
  w.store.addSpecReview({
    card_id: "A-1",
    round: 1,
    verdict: "FAIL",
    reply: "VERDICT: FAIL\n- [high] change C1",
    draft_sha256: sha256(OK_BODY),
    draft: null,
  });
  seedSpecState(w.store, "A-1", "FAIL", OK_BODY, "Card");
  const r = await w.review();
  expect(r).toMatchObject({ kind: "FAIL", findings: "VERDICT: FAIL\n- [high] change C1" });
});

test("a store fault is still an error", async () => {
  const w = world(OK_BODY, true);
  const r = await w.review();
  expect(r.kind).toBe("error");
});

const CARD = [
  "## What\nKeep it working.\n\n## Acceptance criteria\n",
  ...[1, 2, 3, 4, 5, 6].map((n) => `C${n} | kind: unit | assert: item ${n} works\n`),
].join("\n");

function editOf(n: number): string {
  return CARD.replace(`item ${n} works`, `item ${n} works well`);
}

for (const range of ["C2-C5", "C2–C5", "C2—C5", "C2 to C5", "C2 to 5"]) {
  test(`a range ${range} names criterion 4 and not criterion 6`, () => {
    const before = { title: "Card", text: CARD };
    const findings = `- [high] ${range} are vague`;
    expect(editRefusal(before, { title: "Card", text: editOf(4) }, findings)).toBeNull();
    expect(editRefusal(before, { title: "Card", text: editOf(6) }, findings)).toContain(
      "criterion 6",
    );
  });
}

test("a malformed criterion record gives a failed review with the full refusal", async () => {
  const w = world(BAD_RECORD);
  const r = await w.review();
  expect(r.kind).toBe("FAIL");
  if (r.kind === "FAIL") expect(r.findings).toContain("malformed criterion record");
});

/** The git of a repo whose origin holds `src/app.ts` with `realFn` and nothing else. */
const flowGit: CliDeps["git"] = () => async (req) => {
  const stdout = fakeNameGit({ "src/app.ts": "export function realFn() {}\n" })(req.args);
  return ok({ exitCode: stdout === null ? 128 : 0, stdout: stdout ?? "", stderr: "" });
};

const flowCard = (where: string) =>
  `## Goal\n\nKeep it working.\n\n${where}## Acceptance criteria\n\nC1 | kind: unit | assert: works\n`;
// Many values that origin does not have: the finding is long and must reach the writer whole.
const MANY = Array.from({ length: 40 }, (_, i) => `\`missingValue${i}\``).join(", ");
const ORIGIN_BAD = flowCard(`## Where the code is\n\n* \`src/app.ts\`: ${MANY}\n\n`);
const RECORD_BAD = "## Goal\n\nKeep it working.\n\n## Acceptance criteria\n\nC1 | works somehow\n";
const FLOW_GATE_BAD = flowCard("").replace("works", "the gate stays under 300 s");

/** The card is groomed with the real review and a writer that adds a criterion and fixes nothing. */
async function flow(body: string, seed?: (store: Store) => void) {
  const written: WriterInput[] = [];
  const repo = "/r/o/r";
  const rig = await groomRig({
    tick: { ready_floor: 1 },
    noCard: ["p"],
    seams: {
      write: async (input) => {
        written.push(input);
        return {
          ok: true,
          title: input.title,
          // Each round puts its own missing value first, so the last refusal is told from the first.
          text: input.text.replace(
            "`src/app.ts`: ",
            `\`src/app.ts\`: \`round${written.length}Value\`, `,
          ),
        };
      },
    },
  });
  rig.fakes.get("p")?.put("P-1", "Backlog", "card P-1", body, {
    projectId: "P-p",
    milestone: "M1",
    milestoneOrder: 1,
    rank: 1,
  });
  const project = rig.config.projects?.p;
  if (project === undefined) throw new Error("no project");
  Object.assign(project, { repo });
  mkdirSync(join(rig.dir, ".devd"), { recursive: true });
  writeFileSync(join(rig.dir, ".devd", "config.json"), JSON.stringify(rig.config));
  seed?.(rig.store);
  const tracker = rig.fakes.get("p");
  if (tracker === undefined) throw new Error("no tracker");
  const { factory } = fakeFactory({ "c-p": tracker });
  const errors: string[] = [];
  const reviewer = new FakeSpecReviewer(() => ok({ message: "VERDICT: PASS", usage: null }));
  const shell: CliDeps = {
    clock: rig.clock,
    env: { HOME: rig.dir, K: "k" },
    cwd: repo,
    out: () => {},
    err: (t) => errors.push(t),
    which: () => null,
    tracker: factory,
    reviewer: reviewer.factory(),
    verifyResults: storedVerifyResults,
    git: flowGit,
    runner: () => {
      throw new Error("no session launch");
    },
    codeHost: () => {
      throw new Error("no shipping");
    },
    readStdin: async () => "",
  };
  Object.assign(rig.seams, {
    review: (id: string, p: string) =>
      groomReview({
        card: CardRef.parse(id),
        project: p,
        config: rig.config,
        home: rig.dir,
        shell,
        store: rig.store,
      }),
  });
  // Each launched unit ends between two passes.
  for (let i = 0; i < 200 && rig.store.eventsOfKind("groom.exit").length === 0; i++) {
    await rig.pass();
    await rig.units.settle();
  }
  return { rig, written, shell, repo, reviewer, errors };
}

test("the writer gets the whole origin refusal, and three failed rounds end with the last refusal", async () => {
  const w = await flow(ORIGIN_BAD);
  const refusal = await originCheck(w.shell, w.rig.config, w.rig.dir, ORIGIN_BAD, "p");
  const detail = refusal.refusal?.detail ?? "";
  expect(detail.length).toBeGreaterThan(1500);
  expect(detail).toContain("missingValue39");
  expect(w.written).toHaveLength(3);
  expect(w.written[0]?.findings).toBe(detail);
  expect(w.reviewer.prompts).toHaveLength(0);
  const exit = w.rig.store.eventsOfKind("groom.exit");
  expect(exit).toHaveLength(1);
  const message = w.rig.store.getMessage(Number(exit[0]?.data.message))?.text ?? "";
  // The end message holds the refusal of the last text, which names the value of round 3.
  expect(message).toContain("round3Value");
  expect(w.written[2]?.findings).toContain("round2Value");
});

test("the writer gets the whole refusal of a malformed criterion record", async () => {
  const w = await flow(RECORD_BAD);
  expect(w.written.length).toBeGreaterThan(0);
  expect(w.written[0]?.findings).toContain("malformed criterion record");
  expect(w.rig.store.eventsOfKind("groom.exit")).toHaveLength(1);
});

test("the writer gets the whole refusal of a gate criterion", async () => {
  const w = await flow(FLOW_GATE_BAD);
  expect(w.written.length).toBeGreaterThan(0);
  const problem = gateCriterionCheck(FLOW_GATE_BAD);
  if (problem === null) throw new Error("the text has no gate problem");
  expect(w.written[0]?.findings).toBe(describeGateCriterionProblem(problem));
});

test("the writer gets the whole refusal of a symptom query with a fault", async () => {
  const w = await flow(SYMPTOM_BAD);
  const refused = await symptomRefusal(w.rig.store, SYMPTOM_BAD);
  if (refused === null) throw new Error("the text has no symptom refusal");
  expect(w.written.length).toBeGreaterThan(0);
  expect(w.written[0]?.findings).toBe(formatRefusal(refused));
});

test("the writer gets the last stored finding for an unchanged text", async () => {
  const stored = "VERDICT: FAIL\n- [high] change C1 so that it says what works";
  const w = await flow(OK_BODY, (store) => {
    store.addSpecReview({
      card_id: "P-1",
      round: 1,
      verdict: "FAIL",
      reply: stored,
      draft_sha256: sha256(OK_BODY),
      draft: null,
    });
    seedSpecState(store, "P-1", "FAIL", OK_BODY, "card P-1");
  });
  expect(w.written.length).toBeGreaterThan(0);
  expect(w.written[0]?.findings).toContain("- [high] change C1 so that it says what works");
});
