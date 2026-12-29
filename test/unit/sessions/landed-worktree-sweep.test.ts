/** The landed-worktree sweep keeps every worktree that holds work that is not saved. */
import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { err, ok } from "../../../src/core/result.ts";
import { type NewSession, Store } from "../../../src/core/store.ts";
import { removeLandedWorktrees, removeWorktree } from "../../../src/sessions/worktrees.ts";
import type { GitRunner } from "../../../src/vcs/git.ts";
import { tempDir } from "../../helpers/tmp.ts";

type Reply = { exit: number; out?: string } | "cannot-run";
type Call = { readonly cwd: string; readonly args: readonly string[] };

const ORIGIN = "refs/remotes/origin/main^{commit}";
const LOCAL = "refs/heads/main^{commit}";
const marker = "?? .devd/setup-done";

/** Replies for card A-1; every other card is healthy. Unlisted commands exit 0 with no output. */
type Script = {
  status?: Reply;
  branchRef?: Reply;
  originRef?: Reply;
  localRef?: Reply;
  branchLog?: Reply;
  headLog?: Reply;
  mergeTree?: Reply;
};

/** The cached tracker state of a card; null leaves it with no cached row. Unset, Done. */
type States = Partial<Record<string, string | null>>;

function trackerRow(store: Store, card: string, state: string): void {
  store.upsertTrackerCard({
    connection: "c",
    linear_id: LinearId.parse(card),
    title: "t",
    state_id: "s",
    state_name: state,
    url: "",
    refreshed_at: 1,
  });
}

const TIP = "a".repeat(40);

/**
 * The fake origin. It holds the tip of every branch but the scripted card's, when the script says
 * that branch has commits of its own: that push is refused, so the branch stays.
 */
function remoteReply(args: readonly string[], script: Script) {
  const branch = args.at(-1) ?? "";
  const refused =
    branch.endsWith("devd/A-1") &&
    script.branchLog !== undefined &&
    script.branchLog !== "cannot-run" &&
    (script.branchLog.exit !== 0 || script.branchLog.out);
  const done = { exitCode: 0, stdout: "", stderr: "" };
  if (args[0] === "remote") return done;
  if (args[0] === "rev-parse" && args.length === 2 && branch.startsWith("refs/heads/"))
    return { ...done, stdout: `${TIP}\n` };
  if (args[0] === "ls-remote") return refused ? done : { ...done, stdout: `${TIP}\t${branch}\n` };
  if (args[0] === "push") return refused ? { ...done, exitCode: 1, stderr: "refused" } : done;
  return undefined;
}

function setup(script: Script, opts: { dirA1?: boolean; states?: States } = {}) {
  const clock = new FakeClock(5_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const roots: Record<string, string> = {};
  const paths: Record<string, string> = {};
  for (const [i, card] of ["A-1", "A-2"].entries()) {
    const root = tempDir();
    roots[card] = root;
    const path = join(root, ".devd", "worktrees", card);
    if (card === "A-2" || opts.dirA1 !== false) mkdirSync(path, { recursive: true });
    paths[card] = path;
    store.upsertCard({
      card_id: CardId.parse(card),
      repo: "r",
      card_class: null,
      spawn_time: 1,
      merge_time: 1_000,
      wall_time_ms: null,
      input_tokens: null,
      cache_read_tokens: null,
      cache_creation_tokens: null,
      output_tokens: null,
    });
    const state = opts.states?.[card];
    if (state !== null) trackerRow(store, card, state ?? "Done");
    const session: NewSession = {
      session_id: `00000000-0000-4000-8000-00000000000${i}`,
      name: `eng:${card}`,
      role: "engineer",
      card_id: card,
      project: "p",
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: "/w",
      status: "gone",
      started_at: 1,
    };
    store.insertSession(session);
    store.recordWorktree({
      card_id: card,
      machine: "hq",
      path,
      branch: `devd/${card}`,
      created_at: 1,
    });
  }
  const calls: Call[] = [];
  /** Which scripted reply, if any, answers this command for card A-1. */
  const replyFor = ({ cwd, args }: Call): Reply | undefined => {
    const last = args.at(-1) ?? "";
    const own = cwd === roots["A-1"];
    const inTree = args.includes(paths["A-1"] ?? "");
    const matches: [boolean, Reply | undefined][] = [
      [inTree && args.includes("status"), script.status],
      [own && args.includes("merge-tree"), script.mergeTree],
      [last === "refs/heads/devd/A-1^{commit}", script.branchRef],
      [own && last === ORIGIN, script.originRef],
      [own && last === LOCAL, script.localRef],
      [inTree && last.endsWith("..HEAD"), script.headLog],
      [last.endsWith("..refs/heads/devd/A-1"), script.branchLog],
    ];
    return matches.find(([hit]) => hit)?.[1];
  };
  const git: GitRunner = async ({ cwd, args }) => {
    calls.push({ cwd, args });
    const reply = replyFor({ cwd, args });
    if (reply === "cannot-run") return err("spawn failed");
    const remote = remoteReply(args, script);
    if (remote !== undefined) return ok(remote);
    return ok({ exitCode: reply?.exit ?? 0, stdout: reply?.out ?? "", stderr: "" });
  };
  const sweep = (terminalNames?: (connection: string) => readonly string[]) =>
    removeLandedWorktrees({
      store,
      git,
      clock,
      lockDir: join(tempDir(), "locks"),
      transport: undefined,
      ...(terminalNames === undefined ? {} : { terminalNames }),
    });
  const mutations = (card: string) =>
    calls.filter(
      (c) =>
        (c.args[0] === "worktree" && c.args.includes(paths[card] ?? "")) ||
        (c.args[0] === "branch" && c.args.includes(`devd/${card}`)),
    );
  return { store, calls, sweep, mutations, paths, git };
}

describe("the sweep reads the status", () => {
  test("the status command lists untracked files and not ignored files", async () => {
    const t = setup({ status: { exit: 0, out: `${marker}\n` } });
    await t.sweep();
    const status = t.calls.find((c) => c.args.includes("status"));
    expect(status?.args).toEqual(
      expect.arrayContaining(["status", "--porcelain", "--untracked-files=all"]),
    );
    expect(status?.args).not.toContain("--ignored");
  });

  for (const out of ["", `${marker}\n`]) {
    test(`devd's own files are clean: ${JSON.stringify(out)}`, async () => {
      const t = setup({ status: { exit: 0, out } });
      const res = await t.sweep();
      expect(res.removed).toEqual(["A-1", "A-2"]);
      expect(res.warnings).toEqual([]);
    });
  }

  for (const out of [
    "?? .devd/setup-done.bak\n",
    "?? sub/.devd/setup-done\n",
    "?? .devd/other\n",
    " M src/a.ts\n",
    "?? .devd/config.json\n",
    `${marker}\n?? notes.txt\n`,
  ]) {
    test(`kept for ${JSON.stringify(out)}`, async () => {
      const t = setup({ status: { exit: 0, out } });
      const res = await t.sweep();
      expect(res.removed).toEqual(["A-2"]);
      expect(t.mutations("A-1")).toEqual([]);
      expect(res.warnings.filter((w) => w.startsWith("A-1:"))).toHaveLength(1);
    });
  }
});

describe("the sweep reads the commits", () => {
  const commit = { exit: 0, out: "abc1234 work\n" };
  const keptCases: [string, Script][] = [
    ["branch commits", { branchLog: commit }],
    ["branch absent, HEAD commit", { branchRef: { exit: 1 }, headLog: commit }],
    ["merged branch, detached HEAD commit", { branchLog: { exit: 0 }, headLog: commit }],
  ];
  for (const [name, script] of keptCases) {
    test(`kept: ${name}`, async () => {
      const t = setup(script);
      const res = await t.sweep();
      expect(res.removed).toEqual(["A-2"]);
      expect(t.mutations("A-1")).toEqual([]);
      expect(res.warnings.filter((w) => w.startsWith("A-1:"))).toHaveLength(1);
    });
  }

  test("origin default is the base when both exist", async () => {
    const t = setup({ branchLog: commit });
    await t.sweep();
    const log = t.calls.find(
      (c) => c.args.at(-1) === "refs/remotes/origin/main..refs/heads/devd/A-1",
    );
    expect(log).toBeDefined();
    expect(t.calls.some((c) => c.args.at(-1) === "refs/heads/main..refs/heads/devd/A-1")).toBe(
      false,
    );
  });

  test("branch absent and HEAD on the default branch: removed, no branch delete", async () => {
    const t = setup({ branchRef: { exit: 1 } });
    const res = await t.sweep();
    expect(res.removed).toEqual(["A-1", "A-2"]);
    expect(t.calls.some((c) => c.args.includes("-D") && c.args.includes("devd/A-1"))).toBe(false);
    expect(t.store.getWorktree("A-1", "hq")).toBeNull();
  });

  test("origin default absent: the local default is the base", async () => {
    const t = setup({ originRef: { exit: 1 } });
    const res = await t.sweep();
    expect(res.removed).toEqual(["A-1", "A-2"]);
    expect(t.calls.some((c) => c.args.at(-1) === "refs/heads/main..refs/heads/devd/A-1")).toBe(
      true,
    );
    expect(t.store.getWorktree("A-1", "hq")).toBeNull();
  });
});

describe("a check that fails keeps the row", () => {
  const failing: [string, keyof Script][] = [
    ["the status", "status"],
    ["the card ref check", "branchRef"],
    ["the origin default ref check", "originRef"],
    ["the local default ref check", "localRef"],
    ["the branch log", "branchLog"],
    ["the HEAD log", "headLog"],
  ];
  for (const [name, key] of failing) {
    const replies: [string, Reply][] = [
      ["exit 1", { exit: 1 }],
      ["exit 2", { exit: 2 }],
      ["cannot run", "cannot-run"],
    ];
    // Exit 1 is "absent" only for a ref check; for the others it is a failure.
    const isRef = key.endsWith("Ref");
    for (const [how, reply] of replies.filter(([h]) => !(isRef && h === "exit 1"))) {
      test(`${name}: ${how}`, async () => {
        // The local default is only read when origin's ref is absent.
        const script: Script = key === "localRef" ? { originRef: { exit: 1 } } : {};
        script[key] = reply;
        const t = setup(script);
        const res = await t.sweep();
        expect(res.removed).toEqual(["A-2"]);
        expect(t.mutations("A-1")).toEqual([]);
        expect(t.store.getWorktree("A-1", "hq")).not.toBeNull();
        expect(res.warnings.filter((w) => w.startsWith("A-1:"))).toHaveLength(1);
      });
    }
  }

  test("both default refs absent", async () => {
    const t = setup({ originRef: { exit: 1 }, localRef: { exit: 1 } });
    const res = await t.sweep();
    expect(res.removed).toEqual(["A-2"]);
    expect(t.mutations("A-1")).toEqual([]);
    expect(res.warnings.filter((w) => w.startsWith("A-1:"))).toHaveLength(1);
  });
});

describe("a worktree directory that is already gone", () => {
  const commit = { exit: 0, out: "abc1234 work\n" };
  const kept = (res: { warnings: string[] }) => res.warnings.filter((w) => w.startsWith("A-1:"));

  test("an unmerged branch is kept with a warning", async () => {
    const t = setup({ branchLog: commit }, { dirA1: false });
    const res = await t.sweep();
    expect(res.removed).toEqual(["A-2"]);
    expect(t.mutations("A-1")).toEqual([]);
    expect(kept(res)).toHaveLength(1);
  });

  test("a merge test that cannot run keeps the branch, and the next card is still removed", async () => {
    const t = setup({ branchLog: commit, mergeTree: "cannot-run" }, { dirA1: false });
    const res = await t.sweep();
    expect(res.removed).toEqual(["A-2"]);
    expect(t.mutations("A-1")).toEqual([]);
    expect(kept(res)).toHaveLength(1);
  });

  test("a merged branch is removed", async () => {
    const t = setup({}, { dirA1: false });
    const res = await t.sweep();
    expect(res.removed).toEqual(["A-1", "A-2"]);
    expect(t.store.getWorktree("A-1", "hq")).toBeNull();
  });

  test("a card ref check that exits 2 keeps the row and the branch", async () => {
    const t = setup({ branchRef: { exit: 2 } }, { dirA1: false });
    const res = await t.sweep();
    expect(res.removed).toEqual(["A-2"]);
    expect(t.mutations("A-1")).toEqual([]);
    expect(t.store.getWorktree("A-1", "hq")).not.toBeNull();
    expect(kept(res)).toHaveLength(1);
  });
});

/**
 * A-1 is a landed card with a gone Engineer and a clean worktree: the sweep removes it when its
 * card is over. Every other state keeps it, though the merge time is set.
 */
describe("the card state decides", () => {
  const kept = async (states: States, names?: () => readonly string[]) => {
    const t = setup({}, { states });
    const res = await t.sweep(names);
    expect(res.removed).not.toContain("A-1");
    expect(t.mutations("A-1")).toEqual([]);
    expect(t.store.getWorktree("A-1", "hq")).not.toBeNull();
    return res;
  };

  test("a card in Done is removed", async () => {
    const t = setup({});
    const res = await t.sweep();
    expect(res.removed).toEqual(["A-1", "A-2"]);
    expect(t.mutations("A-1").map((c) => c.args[0])).toEqual(["worktree", "branch"]);
    expect(t.store.getWorktree("A-1", "hq")).toBeNull();
  });

  test("a landed card reopened to In Progress is kept", async () => {
    const res = await kept({ "A-1": "In Progress" });
    expect(res.removed).toEqual(["A-2"]);
    expect(res.warnings).toEqual([]);
  });

  test("a landed card in In Review is kept", async () => {
    const res = await kept({ "A-1": "In Review" });
    expect(res.removed).toEqual(["A-2"]);
    expect(res.warnings).toEqual([]);
  });

  test("a card with no stage row and no done record reads as todo and is kept, without a warning", async () => {
    const res = await kept({ "A-1": null });
    expect(res.removed).toEqual(["A-2"]);
    expect(res.warnings).toEqual([]);
  });
});

describe("an inherited worktree", () => {
  /** Card A-1 with an inherited worktree and, with a state, a cached tracker row. */
  function inherited(script: Script, state: string | null) {
    const t = setup(script, { states: { "A-1": state } });
    t.store.recordWorktree({
      card_id: "A-1",
      machine: "hq",
      path: t.paths["A-1"] ?? "",
      branch: "devd/A-1",
      retained: true,
      created_at: 1,
    });
    return t;
  }
  const untouched = async (
    t: ReturnType<typeof setup>,
    names?: () => readonly string[],
    warnings: string[] = [],
  ) => {
    const res = await t.sweep(names);
    expect(res.removed).toEqual(["A-2"]);
    expect(res.warnings).toEqual(warnings);
    expect(t.calls.filter((c) => c.args.includes(t.paths["A-1"] ?? ""))).toEqual([]);
    expect(t.store.getWorktree("A-1", "hq")?.retained).toBe(true);
  };

  test("a landed card in a terminal state releases it: removed when it holds no work", async () => {
    const t = inherited({}, "Done");
    const res = await t.sweep();
    expect(res.removed).toEqual(["A-1", "A-2"]);
    expect(t.mutations("A-1").map((c) => c.args[0])).toEqual(["worktree", "branch"]);
    expect(t.store.getWorktree("A-1", "hq")).toBeNull();
  });

  test("with unsaved work it is kept, by the same reason as any other worktree", async () => {
    const dirty = { exit: 0, out: " M a.ts\n" };
    const plain = await setup({ status: dirty }).sweep();
    const t = inherited({ status: dirty }, "Done");
    const res = await t.sweep();
    expect(res.removed).toEqual(["A-2"]);
    expect(res.warnings).toEqual(plain.warnings);
    expect(res.warnings).toHaveLength(1);
    expect(t.mutations("A-1")).toEqual([]);
    expect(t.store.getWorktree("A-1", "hq")?.retained).toBe(true);
  });

  test("commits that are not in the default branch keep it", async () => {
    const t = inherited(
      { branchLog: { exit: 0, out: "abc1234 work\n" }, mergeTree: { exit: 1 } },
      "Done",
    );
    const res = await t.sweep();
    expect(res.removed).toEqual(["A-2"]);
    expect(res.warnings).toHaveLength(1);
    expect(t.mutations("A-1")).toEqual([]);
  });

  for (const state of ["In Progress", "In Review", null])
    test(`a landed card ${state === null ? "with no cached tracker row" : `in state ${state}`} holds it`, async () => {
      await untouched(inherited({}, state), undefined, []);
    });

  test("a card with no merge time and a terminal state releases it", async () => {
    const t = inherited({}, "Done");
    const card = t.store.getCard(CardId.parse("A-1"));
    if (card === null) throw new Error("no card");
    t.store.upsertCard({ ...card, merge_time: null });
    const res = await t.sweep();
    expect(res.removed).toEqual(["A-1", "A-2"]);
  });

  test("a card whose Engineer is not gone holds it", async () => {
    const t = inherited({}, "Done");
    t.store.insertSession({
      session_id: "00000000-0000-4000-8000-000000000009",
      name: "eng:A-1",
      role: "engineer",
      card_id: "A-1",
      project: "p",
      machine: "hq",
      runtime: "claude",
      handle: "h2",
      cwd: "/w",
      status: "running",
      started_at: 2,
    });
    const res = await t.sweep();
    expect(res.removed).toEqual(["A-2"]);
    expect(t.mutations("A-1")).toEqual([]);
    expect(t.store.getWorktree("A-1", "hq")?.retained).toBe(true);
  });

  test("a direct removal of a held worktree is still refused", async () => {
    const t = inherited({}, "Done");
    const row = t.store.getWorktree("A-1", "hq");
    if (row === null) throw new Error("no row");
    const res = await removeWorktree(row, t.store, t.git);
    expect(res.ok ? "" : res.error).toContain("this inherited worktree is retained");
    expect(t.calls).toEqual([]);
  });
});
