/** `devd red-main repair`: the chief of staff or the owner names the repair card of a red main. */

import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { clockDeadline } from "../../../src/core/deadline.ts";
import { CardId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok } from "../../../src/core/result.ts";
import type { RunRequest } from "../../../src/core/run.ts";
import { Store } from "../../../src/core/store.ts";
import { openConnection } from "../../../src/trackers/cards.ts";
import type { CodeHost, CodeHostError, Unreadable } from "../../../src/vcs/code-host.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { depsFor, homeWith } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

const clock = new FakeClock(1_800_000_000_000);
const as = (id: string) => ({ DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: id });
const ids = {
  tl: "00000000-0000-4000-8000-0000000000a1",
  em: "00000000-0000-4000-8000-0000000000a3",
  eng: "00000000-0000-4000-8000-0000000000a4",
  ver: "00000000-0000-4000-8000-0000000000a5",
  ops: "00000000-0000-4000-8000-0000000000a6",
};

const ORIGIN = "git@example.invalid:one.git";
const MAIN = "2".repeat(40);
const AHEAD = "b".repeat(40);
const TREE = "e".repeat(40);
const CHECK = "tests/red.test.ts";
const STATES = { ready: "Todo", in_progress: "Doing", in_review: "Checking", done: "Done" };

const CARD_TEXT = [
  "## Acceptance criteria",
  "",
  "C1 | kind: unit | repo: one | run: `bun test` | assert: it works",
  "",
].join("\n");

type Who = "ops" | "em" | "tl" | "eng" | "ver" | null;

/** A folder that git reads as a repository whose origin is ORIGIN; it needs no git process to build. */
function bareRepo(origin = ORIGIN): string {
  const dir = tempDir();
  const git = join(dir, ".git");
  mkdirSync(join(git, "objects"), { recursive: true });
  mkdirSync(join(git, "refs"));
  writeFileSync(join(git, "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(
    join(git, "config"),
    `[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = ${origin}\n`,
  );
  return dir;
}

/** Stands in for `git remote get-url origin`: reads the origin from the folder's own git config. */
const gitOrigin = async (req: RunRequest) => {
  const text = readFileSync(join(req.cwd ?? "", ".git", "config"), "utf8");
  const url = /url = (.*)/.exec(text)?.[1] ?? "";
  return ok({
    pid: 1,
    exitCode: 0,
    signal: null,
    timedOut: false,
    stdout: `${url}\n`,
    stderr: "",
    truncated: false,
    durationMs: 1,
  });
};

async function world(
  opts: { operator?: boolean; incident?: boolean; healthyOwner?: boolean } = {},
) {
  const repo = bareRepo(opts.healthyOwner ? "git@example.invalid:two.git" : ORIGIN);
  const config: Config = {
    ...(opts.operator === false ? {} : { operator: { enabled: true } }),
    connections: {
      one: {
        kind: "linear",
        workspace: "w",
        team: "A",
        api_key_env: "K1",
        states: STATES,
      },
    },
    projects: {
      p: { repo, connection: "one" },
      ...(opts.healthyOwner ? { q: { repo: bareRepo(), connection: "one", teams: ["B"] } } : {}),
    },
  };
  const home = homeWith(config);
  mkdirSync(join(home, ".devd", "locks"));
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const add = (
    id: string,
    role: "tl" | "em" | "operator" | "engineer",
    name: string,
    extra: { card_id?: string; verifier?: true } = {},
  ) =>
    store.insertSession({
      session_id: id,
      name,
      role,
      card_id: null,
      project: role === "em" || role === "operator" ? null : "p",
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: "/w",
      status: "running",
      started_at: 1,
      ...extra,
    });
  add(ids.tl, "tl", "tl:p");
  add(ids.em, "em", "em");
  add(ids.ops, "operator", "ops");
  add(ids.eng, "engineer", "eng:A-9", { card_id: "A-9" });
  add(ids.ver, "engineer", "ver:A-9", { card_id: "A-9", verifier: true });
  if (opts.incident !== false) store.openBaseRedRow(ORIGIN, MAIN, CHECK, "failed on main");
  const tracker = new FakeTracker([
    { id: "todo", name: "Todo" },
    { id: "doing", name: "Doing" },
    { id: "checking", name: "Checking" },
    { id: "done", name: "Done" },
    { id: "canceled", name: "Canceled", type: "canceled" },
  ]);
  tracker.put("A-1", "Doing", "A card", CARD_TEXT);
  tracker.put("A-2", "Doing", "A card", CARD_TEXT);
  tracker.put("A-3", "Done", "A closed card", "text");
  const fake = fakeFactory({ one: tracker });
  const cli = (argv: string[], who: Who) => {
    const sid = who === null ? null : ids[who];
    return runMain(argv, {
      home,
      clock,
      env: { K1: "key", ...(sid === null ? {} : as(sid)) },
      tracker: fake.factory,
    });
  };
  return { home, repo, store, tracker, fake, cli, config };
}

/** The real entry point, with git replaced: the unit tier starts no process. */
async function runMain(argv: readonly string[], at: Parameters<typeof depsFor>[0]) {
  let out = "";
  let errText = "";
  const deps = depsFor(
    at,
    (t) => {
      out += t;
    },
    (t) => {
      errText += t;
    },
  );
  const code = await main(argv, { ...deps, exec: gitOrigin });
  return { code, out, err: errText };
}

const repairs = (store: Store) => store.eventsOfKind("red-main.repair").map((e) => e.data);

describe("devd red-main repair", () => {
  test("the chief of staff names the card; the record holds the reason and the caller", async () => {
    const w = await world();
    const done = await w.cli(["red-main", "repair", "A-1", "--reason", "the fix is built"], "em");
    expect(done.err).toBe("");
    expect(done.code).toBe(0);
    expect(done.out).toContain("A-1");
    expect(done.out).toContain("replaces none");
    expect(repairs(w.store)).toHaveLength(1);
    expect(repairs(w.store)[0]).toMatchObject({
      project: "p",
      repo: ORIGIN,
      card: "A-1",
      checks: CHECK,
      commit: MAIN,
      reason: "the fix is built",
      caller: "chief-of-staff",
    });
  });

  test("a second call replaces the card, prints the replaced card and keeps the checks", async () => {
    const w = await world();
    await w.cli(["red-main", "repair", "A-1", "--reason", "first"], "em");
    const done = await w.cli(["red-main", "repair", "A-2", "--reason", "second"], "em");
    expect(done.code).toBe(0);
    expect(done.out).toContain("A-2");
    expect(done.out).toContain("replaces A-1");
    const records = repairs(w.store);
    expect(records).toHaveLength(2);
    expect(records[1]).toMatchObject({ card: "A-2", checks: CHECK, commit: MAIN });
    const { repairCardOf } = await import("../../../src/core/repair-records.ts");
    expect(repairCardOf(w.store, ORIGIN)).toBe("w_A-2");
  });

  test("the owner names the card and the record names the owner", async () => {
    const w = await world();
    expect((await w.cli(["red-main", "repair", "A-1", "--reason", "r"], null)).code).toBe(0);
    expect(repairs(w.store)[0]).toMatchObject({ caller: "owner", card: "A-1" });
  });

  test("an Engineer, a verifier, a tech lead, the operator and an EM with no operator split are refused, with no change", async () => {
    const w = await world();
    const refused: Who[] = ["eng", "ver", "tl", "ops"];
    for (const who of refused) {
      const r = await w.cli(["red-main", "repair", "A-1", "--reason", "r"], who);
      expect(r.code).not.toBe(0);
    }
    expect(repairs(w.store)).toEqual([]);
    const solo = await world({ operator: false });
    const r = await solo.cli(["red-main", "repair", "A-1", "--reason", "r"], "em");
    expect(r.code).not.toBe(0);
    expect(repairs(solo.store)).toEqual([]);
  });

  test("a blank reason, no open incident and a closed card are refused, with no change", async () => {
    const w = await world();
    for (const reason of ["", "   "]) {
      const r = await w.cli(["red-main", "repair", "A-1", "--reason", reason], "em");
      expect(r.code).not.toBe(0);
    }
    const closed = await w.cli(["red-main", "repair", "A-3", "--reason", "r"], "em");
    expect(closed.code).not.toBe(0);
    expect(closed.err).toContain("not open");
    expect(repairs(w.store)).toEqual([]);
    const calm = await world({ incident: false });
    const none = await calm.cli(["red-main", "repair", "A-1", "--reason", "r"], "em");
    expect(none.code).not.toBe(0);
    expect(none.err).toContain("no open red-main incident");
    expect(repairs(calm.store)).toEqual([]);
  });
});

// ---- the ship step: the named card takes no main-red hold, and keeps every other gate ----

const UNREAD: Unreadable = { kind: "unreadable", detail: "unused" };
const UNUSED: CodeHostError = { kind: "request-failed", detail: "unused" };
const host: CodeHost = {
  findPr: async () => err(UNUSED),
  openPr: async () => err(UNUSED),
  prState: async () => UNREAD,
  checksAt: async () => UNREAD,
  branchRules: async () => UNREAD,
  branchProtection: async () => UNREAD,
  merge: async () => err(UNUSED),
};

function gitAnswer(card: string, args: readonly string[], root: string): string {
  const [cmd = "", ...rest] = args;
  if (cmd === "rev-parse") {
    if (rest.includes("--show-toplevel")) return root;
    if (rest.includes("--git-common-dir")) return join(root, ".git");
    const revs = rest.filter((a) => !a.startsWith("--"));
    return revs
      .map((r) => (r.endsWith("^{tree}") ? TREE : r.includes("refs/remotes") ? MAIN : AHEAD))
      .join("\n");
  }
  if (cmd === "merge-base") return rest.includes("--is-ancestor") ? "" : MAIN;
  const table: Record<string, string> = {
    "symbolic-ref": `devd/${card}`,
    config: ORIGIN,
    diff: "d",
    log: "Add the greeting\n\nThe card adds it.\n",
  };
  return table[cmd] ?? "";
}

type Gates = { readonly review: "PASS" | "FAIL"; readonly full: boolean };

/** Gives the card a passed stage1, a review verdict, and a passed full run when `full`. */
function seed(store: Store, card: string, gates: Gates) {
  store.saveCardText({
    card_id: card,
    connection: "one",
    title: "A card",
    description: CARD_TEXT,
    saved_at: 1,
  });
  const verified = {
    card_id: CardId.parse(card),
    base_commit: MAIN,
    tree_id: TREE,
    passed: true,
    verified_at: 1,
    result: {
      card_id: card,
      base_commit: MAIN,
      head_commit: AHEAD,
      tree_id: TREE,
      passed: true,
      error_code: null,
      detail: null,
      class: "build_only",
      reason: null,
      fix_check: null,
      base_outcomes: null,
      head_outcomes: null,
      attempt: 1,
      duration_ms: 1,
      verified_at: 1,
    },
  };
  store.putVerification(verified, "static");
  if (gates.full) store.putVerification(verified, "full");
  store.recordReviewVerdict({
    card_id: card,
    base_commit: MAIN,
    head_tree: TREE,
    round: 1,
    verdict: gates.review,
    findings: gates.review === "PASS" ? "[]" : JSON.stringify([{ id: "f1", text: "wrong" }]),
  });
}

/** Ships the card in the home of the world, which holds the incident and the repair record. */
async function shipIn(
  w: Awaited<ReturnType<typeof world>>,
  bare: string,
  gates: Gates,
): Promise<string> {
  const card = `w_${bare}`;
  const root = tempDir("red-main-ship-");
  mkdirSync(join(root, ".devd"), { recursive: true });
  writeFileSync(
    join(root, ".devd", "config.json"),
    JSON.stringify({
      lint: ["stub-lint"],
      build_only: ["stub-build"],
      ship_mode: "direct",
      test: ["stub-test"],
    }),
  );
  const opened = Store.open(join(w.home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  try {
    seed(store, card, gates);
    const access = openConnection(
      { ...w.config, projects: { p: { repo: "example-handle2/one", connection: "one" } } },
      "p",
      { K1: "key" },
      w.fake.factory,
    );
    if (!access.ok) throw new Error(access.error.kind);
    const { shipCard } = await import("../../../src/ship/ship.ts");
    const outcome = await shipCard(
      { card, cwd: root, repo: "example-handle2/one" },
      {
        store,
        clock,
        logger: new MemoryLogger(clock),
        git: async (req: { readonly args: readonly string[] }) =>
          ok({
            exitCode: 0,
            stdout: req.args.includes("--reverse")
              ? `${AHEAD}\x1fAdd the greeting\n\nThe card adds it.\x1e`
              : req.args[0] === "remote"
                ? ORIGIN
                : gitAnswer(card, req.args, root),
            stderr: "",
          }),
        host: () => host,
        tracker: access.value,
        lockDir: join(w.home, "locks"),
        deadlineMs: 30_000,
        startDeadline: (ms: number) => clockDeadline(new FakeClock(0), ms),
      },
    );
    return JSON.stringify(outcome);
  } finally {
    store.close();
  }
}

const PASSED: Gates = { review: "PASS", full: true };

describe("the ship step after devd red-main repair", () => {
  test("the named card takes no main-red hold; every other card is held", async () => {
    const w = await world();
    expect(await shipIn(w, "A-2", PASSED)).toContain("main-red");
    expect(await shipIn(w, "A-1", PASSED)).toContain("main-red");
    const named = await w.cli(["red-main", "repair", "A-1", "--reason", "fix built"], "em");
    expect(named.code).toBe(0);
    expect(await shipIn(w, "A-1", PASSED)).not.toContain("main-red");
    expect(await shipIn(w, "A-2", PASSED)).toContain("main-red");
  });

  test("the named card is still refused when its review is a FAIL", async () => {
    const w = await world();
    await w.cli(["red-main", "repair", "A-1", "--reason", "fix built"], "em");
    const out = await shipIn(w, "A-1", { review: "FAIL", full: true });
    expect(out).toContain("no-review-pass");
    expect(out).not.toContain("main-red");
  });

  test("the named card is still refused when it has no passed full test run", async () => {
    const w = await world();
    await w.cli(["red-main", "repair", "A-1", "--reason", "fix built"], "em");
    const out = await shipIn(w, "A-1", { review: "PASS", full: false });
    expect(out).toContain("no-full-pass");
    expect(out).not.toContain("main-red");
  });

  test("a card of a healthy project cannot replace the repair card of another project", async () => {
    const w = await world({ healthyOwner: true });
    const refused = await w.cli(
      ["red-main", "repair", "A-1", "--reason", "the fix is built"],
      "em",
    );
    expect(refused.code).not.toBe(0);
    expect(refused.err).toContain("no open red-main incident");
    expect(repairs(w.store)).toHaveLength(0);
  });
});
