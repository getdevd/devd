import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { HQ_MACHINE, type PmvEnvironment } from "../../../src/core/config.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { Shown } from "../../../src/pmv/landed-env.ts";
import { type DoneDeps, doneCard } from "../../../src/sessions/done.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { type GitRunner, gitRunner } from "../../../src/vcs/git.ts";
import { GitRepo } from "../../helpers/git-repo.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** The longest one git call of this file may take, in the test and in the code under test. */
const TEST_GIT_MS = 2_000;

const boundedGit =
  (run: GitRunner): GitRunner =>
  (req) =>
    run({ ...req, timeoutMs: TEST_GIT_MS });

const CARD = LinearId.parse("A-1");
const ID = "00000000-0000-4000-8000-000000000001";
const TEXT = `## Goal\n\nThe thing exists.\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: The thing exists.\nC2 | kind: unit | assert: The thing works.\n`;
const DEPLOY_TEXT = `${TEXT}C3 | kind: post-deploy | actor: verifier | host: hq | output: /var/proofs/c3.txt | assert: The released thing works.\n`;

type Call = { card: string; session: string | null; reason?: string; satisfied?: string };

async function world(description = TEXT) {
  const dir = tempDir("devd-satisfied-");
  const clock = new FakeClock(5_000);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const repo = await GitRepo.create({ "a.txt": "one\n" }, join(dir, "repo"));
  const path = join(dir, "repo", ".devd", "worktrees", "A-1");
  await repo.git(["worktree", "add", "-q", path, "-b", "devd/A-1", "main"], TEST_GIT_MS);
  const tree = {
    git: (args: readonly string[]) => repo.git(["-C", path, ...args], TEST_GIT_MS),
    write: (name: string, text: string) => writeFileSync(join(path, name), text),
    commitAll: async (message: string) => {
      await repo.git(["-C", path, "add", "-A"], TEST_GIT_MS);
      await repo.git(["-C", path, "commit", "-q", "-m", message], TEST_GIT_MS);
    },
  };
  const runner = new StubRunner();
  insertOpen(store, {
    session_id: ID,
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p1",
    machine: "hq",
    runtime: "fake",
    handle: ID,
    cwd: path,
    status: "running",
    started_at: 1_000,
  });
  store.setSessionSecretHash(ID, hashSessionSecret("s"));
  runner.status_.set(ID, "running");
  store.recordWorktree({
    card_id: "A-1",
    machine: HQ_MACHINE,
    path,
    branch: "devd/A-1",
    created_at: 1,
  });
  store.saveCardText({
    card_id: CARD,
    connection: "c",
    title: "t",
    description,
    saved_at: 1,
  });
  store.upsertCard({
    card_id: CardId.parse("A-1"),
    repo: "r",
    card_class: null,
    spawn_time: 1_000,
    merge_time: null,
    wall_time_ms: null,
    input_tokens: null,
    cache_read_tokens: null,
    cache_creation_tokens: null,
    output_tokens: null,
  });
  const hq: Call[] = [];
  let hqEnv: Result<PmvEnvironment | undefined, string> = ok(undefined);
  let shown: Shown = "yes";
  const deps: DoneDeps = {
    store,
    runner,
    clock,
    lockDir: join(dir, "locks"),
    rolesDir: join(dir, "roles"),
    git: boundedGit(gitRunner({ clock, logger: new MemoryLogger(clock), env: {} })),
    environmentOf: () => hqEnv,
    environmentShows: async () => shown,
    doneOnHq: async (d) => {
      hq.push(d);
      return ok(undefined);
    },
  };
  const finish = () =>
    doneCard({ card: CARD, blocked: null, alreadySatisfied: true, env: {} }, deps);
  const head = async () => (await tree.git(["rev-parse", "HEAD"])).trim();
  const prove = async (
    n: number,
    over: { verdict?: "PASS" | "FAIL"; commit?: string; environment?: string } = {},
  ) => {
    // On a base without the proof ledger this fails by assertion, not by a TypeError.
    expect(typeof store.recordProof).toBe("function");
    return store.recordProof({
      card: "A-1",
      criterion: n,
      verdict: over.verdict ?? "PASS",
      commit: over.commit ?? (await head()),
      evidence: "ran it",
      command: "cmd",
      output: "out",
      ...(over.environment === undefined ? {} : { environment: over.environment }),
    });
  };
  const proveAll = async () => {
    await prove(1);
    await prove(2);
  };
  const merge = () => {
    const row = store.getCard(CardId.parse("A-1"));
    if (row === null) throw new Error("the card row is seeded");
    store.upsertCard({ ...row, merge_time: 2_000 });
  };
  const events = () => store.cardEvents("A-1").length;
  const doneEvents = () => store.cardEventsOfKind("A-1", "card.done");
  return {
    dir,
    store,
    repo,
    tree,
    deps,
    finish,
    head,
    prove,
    proveAll,
    merge,
    events,
    doneEvents,
    hq,
    setShown: (s: Shown) => {
      shown = s;
    },
    setEnv: (e: Result<PmvEnvironment | undefined, string>) => {
      hqEnv = e;
    },
  };
}
type World = Awaited<ReturnType<typeof world>>;

/** The refusal text, with nothing written and no HQ call. */
async function refused(w: World): Promise<string> {
  const before = w.events();
  const res = await w.finish();
  expect(res.ok).toBe(false);
  expect(w.hq).toEqual([]);
  expect(w.events()).toBe(before);
  expect(w.doneEvents()).toEqual([]);
  expect(w.store.getCard(CardId.parse("A-1"))?.merge_time).toBeNull();
  return res.ok ? "" : res.error.kind === "refused" ? res.error.reason : res.error.kind;
}

describe("devd done --already-satisfied", () => {
  test("records one outcome on the checked-out commit with no merge time", async () => {
    const w = await world();
    await w.proveAll();
    const head = await w.head();
    const res = await w.finish();
    expect(res.ok && res.value.kind).toBe("done");
    expect(w.hq).toEqual([{ card: "A-1", session: ID, satisfied: head }]);
    const done = w.doneEvents();
    expect(done.map((e) => e.data.satisfied)).toEqual([head]);
    expect(w.store.getCard(CardId.parse("A-1"))?.merge_time).toBeNull();
    expect(w.store.cardEventsOfKind("A-1", "card.override")).toEqual([]);
    expect(w.store.hasCardDone("A-1")).toBe(true);
    expect(w.store.getSession(ID)).toMatchObject({ status: "gone", exit_reason: "done" });
  });

  test("a second finish answers already-done and writes nothing", async () => {
    const w = await world();
    await w.proveAll();
    await w.finish();
    const before = w.events();
    const total = w.store.listEvents().length;
    w.hq.length = 0;
    const again = await w.finish();
    expect(again.ok && again.value.kind).toBe("already-done");
    expect(w.hq).toEqual([]);
    expect(w.events()).toBe(before);
    expect(w.store.listEvents().length).toBe(total);
  });

  test("a criterion with no proof is refused", async () => {
    const w = await world();
    await w.prove(1);
    expect(await refused(w)).toContain("criterion 2 has no proof");
  });

  test("a FAIL proof is refused", async () => {
    const w = await world();
    await w.prove(1);
    await w.prove(2, { verdict: "FAIL" });
    expect(await refused(w)).toContain("the proof of criterion 2 has verdict FAIL");
  });

  test("a proof on another commit is refused and names both commits", async () => {
    const w = await world();
    const head = await w.head();
    await w.prove(1);
    await w.prove(2, { commit: "b".repeat(40) });
    const text = await refused(w);
    expect(text).toContain(`recorded against ${"b".repeat(12)}`);
    expect(text).toContain(`checked-out commit ${head.slice(0, 12)}`);
  });

  test("a commit beyond the tip is refused", async () => {
    const w = await world();
    w.tree.write("b.txt", "two\n");
    await w.tree.commitAll("more");
    await w.proveAll();
    expect(await refused(w)).toContain("beyond the default branch tip");
  });

  test("an uncommitted change is refused", async () => {
    const w = await world();
    await w.proveAll();
    w.tree.write("a.txt", "changed\n");
    expect(await refused(w)).toContain("beyond the default branch tip");
  });

  test("a clean worktree behind the tip is refused, whichever commit the proofs name", async () => {
    const w = await world();
    const own = await w.head();
    w.repo.write("c.txt", "three\n");
    await w.repo.commitAll("tip moves");
    const tip = (await w.repo.git(["rev-parse", "main"], TEST_GIT_MS)).trim();
    await w.proveAll();
    const first = await refused(w);
    expect(first).toContain("behind the default branch tip");
    expect(first).toContain(own.slice(0, 12));
    expect(first).toContain(tip.slice(0, 12));
    await w.prove(1, { commit: tip });
    await w.prove(2, { commit: tip });
    expect(await refused(w)).toContain("behind the default branch tip");
  });

  test("a card with a merge time is refused", async () => {
    const w = await world();
    await w.proveAll();
    w.merge();
    const res = await w.finish();
    expect(res.ok).toBe(false);
    expect(w.hq).toEqual([]);
    expect(w.doneEvents()).toEqual([]);
    expect(res.ok ? "" : JSON.stringify(res.error)).toContain("already has a merge time");
  });

  test("a post-deploy proof counts only in its required environment", async () => {
    const w = await world(DEPLOY_TEXT);
    w.setEnv(ok({ name: "hq", installed: true }));
    await w.proveAll();
    // Criterion 3 is the verifier's: no proof of it is asked, and a proof of it is not read.
    w.setShown("no");
    expect(await refused(w)).toContain("environment does not show");
    w.setShown("unknown");
    expect(await refused(w)).toContain("(unknown)");
    w.setShown("yes");
    const res = await w.finish();
    expect(res.ok).toBe(true);
    expect(w.doneEvents().map((e) => typeof e.data.satisfied)).toEqual(["string"]);
  });

  test("a post-deploy criterion with no environment configured is refused", async () => {
    const w = await world(DEPLOY_TEXT);
    await w.proveAll();
    await w.prove(3, { environment: "installed" });
    expect(await refused(w)).toContain("has no pmv_environment");
    w.setEnv(err("repo config unreadable"));
    expect(await refused(w)).toContain("repo config unreadable");
  });
});

describe("devd done without --already-satisfied", () => {
  test("a landed card still finishes", async () => {
    const w = await world();
    w.merge();
    const res = await doneCard({ card: CARD, blocked: null, env: {} }, w.deps);
    expect(res.ok && res.value.kind).toBe("done");
    expect(w.doneEvents().map((e) => e.data.satisfied)).toEqual([undefined]);
  });

  test("a card with no merge time is refused", async () => {
    const w = await world();
    const res = await doneCard({ card: CARD, blocked: null, env: {} }, w.deps);
    expect(!res.ok && res.error.kind === "refused" && res.error.reason).toContain(
      "has not landed (no merge time)",
    );
    expect(w.doneEvents()).toEqual([]);
    expect(w.hq).toEqual([]);
  });
});
