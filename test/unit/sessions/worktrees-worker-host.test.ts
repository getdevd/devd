/** The sweep's git commands and directory check run on the row's machine. */
import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseSync } from "@swc/core";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import type { RunOutput } from "../../../src/core/run.ts";
import { Store, type WorktreeRow } from "../../../src/core/store.ts";
import type { Transport, TransportError } from "../../../src/remote/transport.ts";
import type { GitRunner } from "../../../src/vcs/git.ts";
import { tempDir } from "../../helpers/tmp.ts";

const mod: typeof import("../../../src/sessions/worktrees.ts") = await import(
  "../../../src/sessions/worktrees.ts"
);
const {
  atRisk,
  dirTestFor,
  readTextFor,
  refExists,
  removeIfSaved,
  removeLandedWorktrees,
  removeWorktree,
  runnerFor,
} = mod;

/** A test that first asserts the code under test exists, so a base without it fails by assertion. */
function check(name: string, body: () => Promise<void>) {
  test(name, async () => {
    expect(mod.dirTestFor).toBeDefined();
    expect(mod.runnerFor).toBeDefined();
    await body();
  });
}

type Answer = Result<Partial<RunOutput>, TransportError>;
type Pair = readonly [string, string];
/** One exec call or one store delete, in the order they happened. */
type Event = readonly ["exec", string, readonly string[]] | readonly ["delete", string, string];

const ROOT = "/w/repo";
const PATH = "/w/repo/.devd/worktrees/a";
const WORKER: WorktreeRow = {
  card_id: "A-1",
  machine: "example-vm-3",
  path: PATH,
  branch: "devd/A-1",
  created_at: 1,
};
const DOWN: TransportError = { kind: "unreachable", detail: "no route" };
const ORIGIN_MAIN = "refs/remotes/origin/main";
const out = (exitCode: number | null, stdout = "", stderr = ""): Answer =>
  ok({ exitCode, stdout, stderr });

const TIP = "a".repeat(40);

/** The fake origin holds the tip of every branch, so a Done card's branch may go. */
function remoteAnswer(argv: readonly string[]): Answer | undefined {
  const last = argv.at(-1) ?? "";
  if (argv.includes("get-url")) return out(0, "origin\n");
  if (argv.includes("ls-remote")) return out(0, `${TIP}\t${last}\n`);
  if (argv.includes("rev-parse") && !argv.includes("--verify") && last.startsWith("refs/heads/"))
    return out(0, `${TIP}\n`);
  return undefined;
}

/** An answer that the test gives for a remote that cannot be read: it wins over the fake origin. */
const REFUSE = out(1, "", "remote refused");

/** A fake transport. Its calls go into `events`, which a store from `store()` shares. */
function fake(answer: (argv: readonly string[]) => Answer, events: Event[] = []) {
  const transport: Transport = {
    async exec(machine, argv, opts) {
      events.push(["exec", machine, argv]);
      expect(opts.timeoutMs).toBeGreaterThan(0);
      const own = answer(argv);
      const raw = own === REFUSE ? own : (remoteAnswer(argv) ?? own);
      // The worker's default branch is read from its clone: a plain exit 0 names origin/main.
      const named = raw.ok && raw.value.exitCode === 0 && !raw.value.stdout;
      const a = argv.includes("symbolic-ref") && named ? out(0, `${ORIGIN_MAIN}\n`) : raw;
      if (!a.ok) return a;
      const base: RunOutput = {
        pid: 1,
        exitCode: 0,
        signal: null,
        timedOut: false,
        stdout: "",
        stderr: "",
        truncated: false,
        durationMs: 1,
      };
      return ok({ ...base, ...a.value });
    },
  };
  return { events, transport };
}

const noLocal: GitRunner = async () => {
  throw new Error("the local runner must not run");
};

function store(events: Event[]) {
  const s = Store.open(join(tempDir("devd-wt-host-"), "db"), new FakeClock(1_000), {});
  if (!s.ok) throw new Error("store");
  const del = s.value.deleteWorktree.bind(s.value);
  s.value.deleteWorktree = (card, machine) => {
    events.push(["delete", card, machine]);
    del(card, machine);
  };
  return s.value;
}

const g = (...args: string[]) => ["git", "-C", ROOT, ...args];
const probe = ["test", "-d", PATH];
const status = ["git", "-C", ROOT, "-C", PATH, "status", "--porcelain"];
const savedStatus = [...status, "--untracked-files=all"];
const branchRef = g("rev-parse", "--verify", "--quiet", "refs/heads/devd/A-1^{commit}");
const baseRef = g("symbolic-ref", "--quiet", "refs/remotes/origin/HEAD");
const log = g("log", "--format=%h %s", "refs/remotes/origin/main..refs/heads/devd/A-1");
const headLog = [
  "git",
  "-C",
  ROOT,
  "-C",
  PATH,
  "log",
  "--format=%h %s",
  "refs/remotes/origin/main..HEAD",
];
const remove = g("worktree", "remove", "--force", PATH);
const prune = g("worktree", "prune");
const del = g("branch", "-D", "devd/A-1");
const on = (...argvs: string[][]): Event[] => argvs.map((a) => ["exec", "example-vm-3", a]);
const deleted: Event = ["delete", "A-1", "example-vm-3"];

/** Everything a helper needs for a worker row over a fake transport. */
function world(answer: (argv: readonly string[]) => Answer) {
  const events: Event[] = [];
  const t = fake(answer, events);
  const deps = { git: noLocal, transport: t.transport };
  return {
    events,
    store: store(events),
    runner: runnerFor("example-vm-3", deps),
    dirTest: dirTestFor("example-vm-3", deps),
    readText: readTextFor("example-vm-3", deps),
  };
}
const ok0 = () => out(0);
const absent = (a: readonly string[]) => (a[0] === "test" ? out(1) : out(0));
/** Exit 1 for the branch ref check. */
const noBranch = (a: readonly string[]) =>
  a.includes("refs/heads/devd/A-1^{commit}") ? out(1) : out(0);

describe("runnerFor", () => {
  check("a worker's git runs through exec as git -C cwd with the timeout", async () => {
    const events: Event[] = [];
    const t = fake(ok0, events);
    const runner = runnerFor("example-vm-3", { git: noLocal, transport: t.transport });
    const argsList = [
      ["status", "--porcelain", "--untracked-files=all"],
      ["show-ref"],
      ["log"],
      ["worktree", "remove"],
      ["worktree", "prune"],
      ["branch", "-D"],
    ];
    for (const args of argsList) await runner({ cwd: ROOT, args, timeoutMs: 7 });
    expect(events).toEqual(on(...argsList.map((a) => g(...a))));
  });

  check("HQ uses the local runner and never the transport", async () => {
    const events: Event[] = [];
    const t = fake(ok0, events);
    const seen: string[] = [];
    const local: GitRunner = async (r) => {
      seen.push(r.cwd);
      return ok({ exitCode: 0, stdout: "", stderr: "" });
    };
    await runnerFor("hq", { git: local, transport: t.transport })({
      cwd: ROOT,
      args: ["log"],
      timeoutMs: 1,
    });
    expect(seen).toEqual([ROOT]);
    expect(events).toEqual([]);
  });

  check("exit codes and output pass through; a transport error is err", async () => {
    for (const code of [0, 1, 2]) {
      const t = fake(() => out(code, "o", "e"));
      const runner = runnerFor("example-vm-3", { git: noLocal, transport: t.transport });
      expect(await runner({ cwd: ROOT, args: ["log"], timeoutMs: 1 })).toEqual(
        ok({ exitCode: code, stdout: "o", stderr: "e" }),
      );
    }
    const down = fake(() => err(DOWN));
    const runner = runnerFor("example-vm-3", { git: noLocal, transport: down.transport });
    expect((await runner({ cwd: ROOT, args: ["log"], timeoutMs: 1 })).ok).toBe(false);
  });

  check("refExists: exit 1 is absent; exit 2 and a transport error are err", async () => {
    const run = (a: Answer) =>
      refExists(
        runnerFor("example-vm-3", { git: noLocal, transport: fake(() => a).transport }),
        ROOT,
        "refs/heads/x",
      );
    expect(await run(out(0))).toEqual(ok(true));
    expect(await run(out(1))).toEqual(ok(false));
    expect((await run(out(2, "", "boom"))).ok).toBe(false);
    expect((await run(err(DOWN))).ok).toBe(false);
  });
});

describe("dirTestFor", () => {
  check("a worker runs test -d; exit 0, 1, 2 and a transport error", async () => {
    const local = tempDir("devd-wt-local-");
    mkdirSync(local, { recursive: true });
    const answers: [Answer, boolean | null][] = [
      [out(0), true],
      [out(1), false],
      [out(2), null],
      [err(DOWN), null],
    ];
    for (const [answer, want] of answers) {
      const events: Event[] = [];
      const t = fake(() => answer, events);
      // The same path exists on HQ; the worker's answer decides.
      const res = await dirTestFor("example-vm-3", { git: noLocal, transport: t.transport })(local);
      expect(res.ok ? res.value : null).toBe(want);
      expect(events).toEqual([["exec", "example-vm-3", ["test", "-d", local]]]);
    }
  });

  check("HQ checks the file system and never calls the transport", async () => {
    const events: Event[] = [];
    const t = fake(ok0, events);
    const test = dirTestFor("hq", { git: noLocal, transport: t.transport });
    expect(await test(tempDir("devd-wt-hqdir-"))).toEqual(ok(true));
    expect(await test(join(tempDir("devd-wt-hqdir-"), "none"))).toEqual(ok(false));
    expect(events).toEqual([]);
  });
});

describe("helpers on a worker row", () => {
  check("atRisk: directory present keeps the status and log lines", async () => {
    const answer = (a: readonly string[]) => {
      if (a.includes("status")) return out(0, " M f\n?? g\n");
      if (a.includes("log")) return out(0, "abc1234 one\ndef5678 two\n");
      return out(0);
    };
    const w = world(answer);
    expect(await atRisk(WORKER, w.runner, w.dirTest)).toEqual(
      ok({ changes: [" M f", "?? g"], commits: ["abc1234 one", "def5678 two"] }),
    );
    expect(w.events).toEqual(on(probe, status, branchRef, baseRef, log));
  });

  check("atRisk: directory absent has no status call", async () => {
    const w = world((a) =>
      a[0] === "test" ? out(1) : a.includes("log") ? out(0, "abc1234 one\n") : out(0),
    );
    expect(await atRisk(WORKER, w.runner, w.dirTest)).toEqual(
      ok({ changes: [], commits: ["abc1234 one"] }),
    );
    expect(w.events).toEqual(on(probe, branchRef, baseRef, log));
  });

  check("atRisk: branch absent stops after the ref check", async () => {
    const w = world((a) => (a.includes("status") ? out(0, " M f\n") : noBranch(a)));
    expect(await atRisk(WORKER, w.runner, w.dirTest)).toEqual(
      ok({ changes: [" M f"], commits: [] }),
    );
    expect(w.events).toEqual(on(probe, status, branchRef));
  });

  check("removeWorktree: directory present and absent; the delete comes last", async () => {
    const w = world(ok0);
    expect((await removeWorktree(WORKER, w.store, w.runner, w.dirTest)).ok).toBe(true);
    expect(w.events).toEqual([...on(probe, remove, branchRef, del), deleted]);
    const w2 = world(absent);
    expect((await removeWorktree(WORKER, w2.store, w2.runner, w2.dirTest)).ok).toBe(true);
    expect(w2.events).toEqual([...on(probe, prune, branchRef, del), deleted]);
  });

  check("removeWorktree: branch absent runs no branch -D but still deletes the row", async () => {
    const w = world(noBranch);
    expect((await removeWorktree(WORKER, w.store, w.runner, w.dirTest)).ok).toBe(true);
    expect(w.events).toEqual([...on(probe, remove, branchRef), deleted]);
  });

  check("removeIfSaved: clean present and absent", async () => {
    const w = world(ok0);
    expect(await removeIfSaved(WORKER, w.store, w)).toEqual(ok(null));
    expect(w.events).toEqual([
      ...on(
        probe,
        savedStatus,
        branchRef,
        baseRef,
        log,
        probe,
        headLog,
        probe,
        remove,
        branchRef,
        del,
      ),
      deleted,
    ]);
    const w2 = world(absent);
    expect(await removeIfSaved(WORKER, w2.store, w2)).toEqual(ok(null));
    expect(w2.events).toEqual([
      ...on(probe, branchRef, baseRef, log, probe, probe, prune, branchRef, del),
      deleted,
    ]);
  });

  check("removeIfSaved keeps a tree with one status line", async () => {
    const w = world((a) => (a.includes("status") ? out(0, " M f\n") : out(0)));
    expect(await removeIfSaved(WORKER, w.store, w)).toEqual(
      ok("the worktree has changes that are not saved"),
    );
    expect(w.events).toEqual(on(probe, savedStatus));
  });

  check("an HQ row uses the local runner and never the transport", async () => {
    const events: Event[] = [];
    const t = fake(ok0, events);
    const cwds: string[] = [];
    const local: GitRunner = async (r) => {
      cwds.push(r.cwd);
      return ok({ exitCode: 0, stdout: "", stderr: "" });
    };
    const base = tempDir("devd-wt-hq-");
    const hq = { ...WORKER, machine: "hq", path: join(base, ".devd", "worktrees", "a") };
    mkdirSync(hq.path, { recursive: true });
    const deps = { git: local, transport: t.transport };
    const runner = runnerFor("hq", deps);
    const dirTest = dirTestFor("hq", deps);
    const s = store(events);
    expect(
      await removeIfSaved(hq, s, { runner, dirTest, readText: readTextFor("hq", deps) }),
    ).toEqual(ok(null));
    expect((await atRisk(hq, runner, dirTest)).ok).toBe(true);
    expect((await removeWorktree(hq, s, runner, dirTest)).ok).toBe(true);
    expect(cwds.length).toBeGreaterThan(0);
    expect(cwds.every((c) => c === base)).toBe(true);
    expect(events.filter((e) => e[0] === "exec")).toEqual([]);
  });
});

describe("failures on a worker row", () => {
  /** What removeIfSaved runs before it removes: the unsaved-work check on a clean tree. */
  const savedPrefix = [probe, savedStatus, branchRef, baseRef, log, probe, headLog];
  type Run = (w: ReturnType<typeof world>) => Promise<Result<unknown, string>>;
  const helpers: [string, Run][] = [
    ["atRisk", (w) => atRisk(WORKER, w.runner, w.dirTest)],
    ["removeWorktree", (w) => removeWorktree(WORKER, w.store, w.runner, w.dirTest)],
    ["removeIfSaved", (w) => removeIfSaved(WORKER, w.store, w)],
  ];

  check("a transport error or exit 2 at test -d stops every helper", async () => {
    const answers: (() => Answer)[] = [() => err(DOWN), () => out(2, "", "bad")];
    for (const answer of answers) {
      for (const [, run] of helpers) {
        const w = world(answer);
        expect((await run(w)).ok).toBe(false);
        expect(w.events).toEqual(on(probe));
      }
    }
  });

  check("an error at remove, ref or branch -D returns err and runs nothing after it", async () => {
    /** Fails the nth call (from 1) whose command is `needle`. */
    const failAt = (needle: string[], nth: number, answer: Answer) => {
      let seen = 0;
      return (a: readonly string[]) => {
        if (a.join(" ") !== needle.join(" ")) return out(0);
        seen += 1;
        return seen === nth ? answer : out(0);
      };
    };
    const removeWt = [probe, remove];
    const cases: [string[], number, Answer, string[][], string[][]][] = [
      [remove, 1, err(DOWN), removeWt, [...savedPrefix, ...removeWt]],
      [remove, 1, out(2), removeWt, [...savedPrefix, ...removeWt]],
      [branchRef, 2, out(2), [...removeWt, branchRef], [...savedPrefix, ...removeWt, branchRef]],
      [branchRef, 2, err(DOWN), [...removeWt, branchRef], [...savedPrefix, ...removeWt, branchRef]],
      [
        del,
        1,
        out(2),
        [...removeWt, branchRef, del],
        [...savedPrefix, ...removeWt, branchRef, del],
      ],
      [
        del,
        1,
        err(DOWN),
        [...removeWt, branchRef, del],
        [...savedPrefix, ...removeWt, branchRef, del],
      ],
    ];
    for (const [needle, nth, answer, direct, viaSaved] of cases) {
      // removeWorktree checks the ref once; removeIfSaved checks it before and after the removal.
      const directNth = needle === branchRef ? nth - 1 : nth;
      const w = world(failAt(needle, directNth, answer));
      expect((await removeWorktree(WORKER, w.store, w.runner, w.dirTest)).ok).toBe(false);
      expect(w.events).toEqual(on(probe, ...direct.slice(1)));
      const w2 = world(failAt(needle, nth, answer));
      expect((await removeIfSaved(WORKER, w2.store, w2)).ok).toBe(false);
      expect(w2.events).toEqual(on(...viaSaved));
    }
  });

  check("a transport error at worktree prune runs no branch -D", async () => {
    const w = world((a) => (a[0] === "test" ? out(1) : err(DOWN)));
    expect((await removeWorktree(WORKER, w.store, w.runner, w.dirTest)).ok).toBe(false);
    expect(w.events).toEqual(on(probe, prune));
  });

  check("a transport error at status is err", async () => {
    const w = world((a) => (a.includes("status") ? err(DOWN) : out(0)));
    expect((await atRisk(WORKER, w.runner, w.dirTest)).ok).toBe(false);
    expect((await removeIfSaved(WORKER, w.store, w)).ok).toBe(false);
  });
});

describe("production selection", () => {
  type Node = { readonly [key: string]: unknown };
  const isNode = (v: unknown): v is Node => typeof v === "object" && v !== null;
  /** Every node under `root`, depth first. */
  function nodes(root: unknown): Node[] {
    if (Array.isArray(root)) return root.flatMap(nodes);
    if (!isNode(root)) return [];
    return [root, ...Object.entries(root).flatMap(([k, v]) => (k === "span" ? [] : nodes(v)))];
  }
  const named = (n: unknown, type: string, value: string) =>
    isNode(n) && n.type === type && n.value === value;
  /** `callee(args...)` where each argument is the plain expression `args[i]` checks. */
  const callsOf = (root: unknown, callee: string) =>
    nodes(root).filter((n) => n.type === "CallExpression" && named(n.callee, "Identifier", callee));
  const argsOf = (call: Node): unknown[] =>
    Array.isArray(call.arguments)
      ? call.arguments.map((a) => (isNode(a) ? a.expression : null))
      : [];
  /** `row.machine` */
  const isRowMachine = (n: unknown) =>
    isNode(n) &&
    n.type === "MemberExpression" &&
    named(n.object, "Identifier", "row") &&
    named(n.property, "Identifier", "machine");
  /** `factory(row.machine, deps)` */
  const isFactoryCall = (n: unknown, factory: string) => {
    if (!isNode(n) || n.type !== "CallExpression" || !named(n.callee, "Identifier", factory))
      return false;
    const [machine, deps, ...rest] = argsOf(n);
    return isRowMachine(machine) && named(deps, "Identifier", "deps") && rest.length === 0;
  };

  /** The value of the property `key` of an object literal. */
  const propOf = (obj: unknown, key: string): unknown => {
    if (!isNode(obj) || obj.type !== "ObjectExpression" || !Array.isArray(obj.properties))
      return null;
    const found: unknown = obj.properties.find(
      (p: unknown) => isNode(p) && named(p.key, "Identifier", key),
    );
    return isNode(found) ? found.value : null;
  };

  check(
    "the sweep picks the runner, the directory test and the file read by row.machine",
    async () => {
      const file = join(import.meta.dir, "../../../src/sessions/worktrees.ts");
      const ast = parseSync(readFileSync(file, "utf8"), { syntax: "typescript" });
      const sweeps = nodes(ast).filter(
        (n) =>
          n.type === "FunctionDeclaration" && named(n.identifier, "Identifier", "sweepLeftover"),
      );
      expect(sweeps).toHaveLength(1);
      // The parameter is `row`; its one removal call gets both factory calls for row.machine.
      const removals = callsOf(sweeps, "removeIfSaved");
      expect(removals).toHaveLength(1);
      const [row, , machine, ...extra] = argsOf(removals[0] ?? {});
      expect(named(row, "Identifier", "row")).toBe(true);
      expect(isFactoryCall(propOf(machine, "runner"), "runnerFor")).toBe(true);
      expect(isFactoryCall(propOf(machine, "dirTest"), "dirTestFor")).toBe(true);
      expect(isFactoryCall(propOf(machine, "readText"), "readTextFor")).toBe(true);
      // The landing is read through the ledger of the call, so a worker asks HQ.
      expect(extra).toHaveLength(3);
      expect(named(extra[1], "Identifier", "cleanup")).toBe(true);
      expect(named(extra[2], "Identifier", "save")).toBe(true);
      expect(named(extra[0], "Identifier", "ledger")).toBe(true);
      // No factory call or helper call anywhere else in the sweep: no shared runner.
      expect(callsOf(sweeps, "runnerFor")).toHaveLength(1);
      expect(callsOf(sweeps, "dirTestFor")).toHaveLength(1);
      expect(callsOf(sweeps, "readTextFor")).toHaveLength(1);
      expect(callsOf(sweeps, "removeIfSaved")).toHaveLength(1);
      expect(callsOf(sweeps, "removeWorktree")).toEqual([]);
      expect(callsOf(sweeps, "atRisk")).toEqual([]);
    },
  );
});

/** A ledger that holds no landing: the sweep then uses the merge test. */
/** Records the card as landed (merge time 5) with a cached tracker state, Done unless given. */
function closedCard(s: Store, card: string, state = "Done"): void {
  s.upsertCard({
    card_id: CardId.parse(card),
    repo: "r",
    card_class: null,
    spawn_time: 1,
    merge_time: 5,
    wall_time_ms: null,
    input_tokens: null,
    cache_read_tokens: null,
    cache_creation_tokens: null,
    output_tokens: null,
  });
  s.upsertTrackerCard({
    connection: "c",
    linear_id: LinearId.parse(card),
    title: "t",
    state_id: "s",
    state_name: state,
    url: "",
    refreshed_at: 1,
  });
}

describe("removeLandedWorktrees", () => {
  check("sweeps the HQ row locally and leaves the worker row alone", async () => {
    const events: Event[] = [];
    const s = store(events);
    const clock = new FakeClock(1_000);
    const pairs: Pair[] = [
      ["A-1", "hq"],
      ["A-2", "example-vm-3"],
    ];
    const hqRoot = tempDir("devd-wt-sweep-");
    // The worker is off, so the sweep must not ask it.
    s.setMachinePower({ machine: "example-vm-3", state: "stopped", changed_at: 1, idle_polls: 0 });
    for (const [card, machine] of pairs) {
      s.insertSession({
        session_id: `00000000-0000-4000-8000-00000000000${card.slice(-1)}`,
        name: `eng:${card}`,
        role: "engineer",
        card_id: card,
        project: "p",
        machine,
        runtime: "claude",
        handle: "h",
        cwd: "/w",
        status: "gone",
        started_at: 1,
      });
      s.recordWorktree({
        card_id: card,
        machine,
        path: join(hqRoot, ".devd", "worktrees", card),
        branch: `devd/${card}`,
        created_at: 1,
      });
    }
    const reqs: [string, string][] = [];
    const git: GitRunner = async (r) => {
      reqs.push([r.cwd, r.args.join(" ")]);
      const remote = remoteAnswer(["git", ...r.args]);
      const done = remote?.ok ? remote.value : {};
      return ok({ exitCode: done.exitCode ?? 0, stdout: done.stdout ?? "", stderr: "" });
    };
    const t = fake(() => out(0), events);
    for (const [card] of pairs) closedCard(s, card);
    const res = await removeLandedWorktrees({
      store: s,
      git,
      clock,
      lockDir: join(tempDir("devd-wt-lock-"), "locks"),
      transport: t.transport,
    });
    expect(res.removed).toEqual(["A-1"]);
    expect(events.filter((e) => e[0] === "exec")).toEqual([]);
    expect(reqs).toEqual([
      [hqRoot, "rev-parse --verify --quiet refs/heads/devd/A-1^{commit}"],
      [hqRoot, "rev-parse --verify --quiet refs/remotes/origin/main^{commit}"],
      [hqRoot, "remote get-url origin"],
      [hqRoot, "rev-parse --verify --quiet refs/heads/devd/A-1^{commit}"],
      [hqRoot, "rev-parse refs/heads/devd/A-1"],
      [hqRoot, "ls-remote origin refs/heads/devd/A-1"],
      [hqRoot, "log --format=%h %s refs/remotes/origin/main..refs/heads/devd/A-1"],
      [hqRoot, "worktree prune"],
      [hqRoot, "rev-parse --verify --quiet refs/heads/devd/A-1^{commit}"],
      [hqRoot, "branch -D devd/A-1"],
    ]);
    expect(events.filter((e) => e[0] === "delete")).toEqual([["delete", "A-1", "hq"]]);
  });
});

describe("removeLandedWorktrees on worker rows", () => {
  type Seed = {
    readonly card: string;
    readonly session?: Partial<Parameters<Store["insertSession"]>[0]>;
    readonly machine?: string;
    readonly landed?: boolean;
    readonly status?: "gone" | "running" | "unreachable";
    readonly retained?: boolean;
    /** The cached tracker state of the card; unset, Done. */
    readonly state?: string;
  };
  const VM = "example-vm-3";
  type Power = "running" | "stopping" | "stopped";
  const ON: readonly (Power | undefined)[] = ["running", undefined];
  const OFF: readonly Power[] = ["stopped", "stopping"];
  const pathOf = (card: string) => `/w/repo/.devd/worktrees/${card}`;
  const isProbe = (argv: readonly string[]) => argv[0] === "sh";

  /** A store with one gone-or-running Engineer and one worktree row per seed, and the sweep over a fake transport. */
  function sweepWorld(
    seeds: readonly Seed[],
    answer: (argv: readonly string[]) => Answer,
    power?: Power,
    transport?: Transport,
  ) {
    const events: Event[] = [];
    const s = store(events);
    if (power !== undefined)
      s.setMachinePower({ machine: VM, state: power, changed_at: 1, idle_polls: 0 });
    // A card that did not land is open: its Engineer is gone but the card is not over.
    for (const x of seeds) closedCard(s, x.card, x.landed === false ? "In Progress" : x.state);
    for (const [i, seed] of seeds.entries()) {
      const machine = seed.machine ?? VM;
      s.insertSession({
        session_id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
        name: `eng:${seed.card}`,
        role: "engineer",
        card_id: seed.card,
        project: "p",
        machine,
        runtime: "claude",
        handle: "h",
        cwd: pathOf(seed.card),
        status: seed.status ?? "gone",
        started_at: 1,
        ...seed.session,
      });
      s.recordWorktree({
        card_id: seed.card,
        machine,
        path: pathOf(seed.card),
        branch: `devd/${seed.card}`,
        created_at: 1,
        ...(seed.retained === true ? { retained: true } : {}),
      });
    }
    const t = fake(answer, events);
    // One lock directory per world, so a second run shows the lock was released.
    const lockDir = join(tempDir("devd-wt-lock-"), "locks");
    const run = (answered: readonly string[]) =>
      removeLandedWorktrees({
        store: s,
        git: noLocal,
        clock: new FakeClock(1_000),
        lockDir,
        transport: transport ?? t.transport,
        answered,
      });
    const execs = () => events.flatMap((e) => (e[0] === "exec" ? [e[2]] : []));
    const left = () => s.listWorktrees().map((w) => w.card_id);
    return { run, execs, left, store: s };
  }
  /** The probe prints `present`; every other command exits 0 with no output. */
  const present =
    (...cards: string[]) =>
    (argv: readonly string[]) =>
      isProbe(argv)
        ? out(0, cards.map((c) => `${pathOf(c)}\n`).join(""))
        : out(branchGone(argv, cards) ? 1 : 0);

  /** The branch of a card whose directory is gone is gone too: its ref check exits 1. */
  const branchGone = (argv: readonly string[], cards: readonly string[]) =>
    argv.includes("--verify") && !cards.some((c) => argv.some((a) => a.includes(`devd/${c}^`)));

  check(
    "a later verifier cannot bypass the owning Codex builder's private-index check",
    async () => {
      const world = sweepWorld(
        [
          {
            card: "A-1",
            session: { runtime: "remote", launch_runner: "codex", status: "running" },
          },
        ],
        (argv) =>
          argv[2] === "codex-cleanup"
            ? out(0, JSON.stringify({ result: "failed", reason: "private staged work" }))
            : present("A-1")(argv),
      );
      const id = "00000000-0000-4000-8000-000000000000";
      world.store.setSessionSecretHash(id, "a".repeat(64));
      world.store.recordSessionExit(id, "done");
      world.store.appendEvent("session.done-unit-checked", { session: id, machine: VM });
      world.store.insertSession({
        session_id: "00000000-0000-4000-8000-000000000abc",
        name: "verifier:A-1",
        role: "engineer",
        card_id: "A-1",
        project: "p",
        machine: VM,
        runtime: "claude",
        handle: "v",
        cwd: pathOf("A-1"),
        status: "gone",
        started_at: 2,
        verifier: true,
      });
      expect((await world.run([VM])).warnings).toContain("A-1: kept: private staged work");
      expect(world.execs()).toContainEqual(["devd", "worker", "codex-cleanup"]);
      expect(world.execs().some((argv) => argv.includes("remove"))).toBe(false);
      expect(world.left()).toEqual(["A-1"]);
    },
  );

  check("a worker with a running session gets the orphan step and no image prune", async () => {
    const w = sweepWorld([{ card: "A-1" }, { card: "A-2", status: "running" }], present("A-1"));
    await w.run([VM]);
    const last = w.execs().at(-1) ?? [];
    const script = last[2] ?? "";
    expect(script).toContain("docker builder prune -f --filter until=24h");
    expect(script).not.toContain("image prune");
    // The old code ran the orphan step only on an idle worker.
    expect(script).toStartWith(mod.orphanContainers());
    // The live session's directory and its card's row are protected.
    expect(last.slice(3)).toEqual(["sh", pathOf("A-2")]);
    // On the busy worker the landed card's stack is stopped, and before its worktree is removed.
    const calls = w.execs().map((a) => JSON.stringify(a));
    const stop = calls.indexOf(
      JSON.stringify(["sh", "-c", mod.stopStacksScript(), "sh", pathOf("A-1")]),
    );
    const removal = calls.indexOf(
      JSON.stringify(g("worktree", "remove", "--force", pathOf("A-1"))),
    );
    expect(stop).toBeGreaterThan(-1);
    expect(removal).toBeGreaterThan(stop);
  });

  check("removes a clean tree, drops the row of an absent one, keeps unsaved work", async () => {
    const dirty = pathOf("A-3");
    const w = sweepWorld([{ card: "A-1" }, { card: "A-2" }, { card: "A-3" }], (argv) => {
      if (isProbe(argv)) return out(0, `${pathOf("A-1")}\n${dirty}\n`);
      if (argv.includes("status") && argv.includes(dirty)) return out(0, " M f\n");
      return out(branchGone(argv, ["A-1", "A-3"]) ? 1 : 0);
    });
    const res = await w.run([VM]);
    expect(res.removed).toEqual(["A-1"]);
    expect(res.warnings).toEqual(["A-3: kept: the worktree has changes that are not saved"]);
    expect(w.left()).toEqual(["A-3"]);
    const [probeCall, ...rest] = w.execs();
    expect(probeCall?.slice(0, 2)).toEqual(["sh", "-c"]);
    expect(probeCall?.[2]).not.toContain("docker");
    expect(probeCall?.slice(4)).toEqual(["A-1", "A-2", "A-3"].map(pathOf));
    // Before any removal, the stacks of both present trees are stopped: no card has a live session.
    expect(rest[0]).toEqual(["sh", "-c", mod.stopStacksScript(), "sh", pathOf("A-1"), dirty]);
    // The clean-up is the last call, after the removals, so their containers go in this pass.
    const last = rest.at(-1);
    // No session is live and no row is kept, so no path is protected.
    expect(last).toHaveLength(4);
    expect(last?.[2]).toContain("docker ps -aq");
    expect(last?.[2]).toMatch(
      /\(nohup sh -c 'docker builder prune -f --filter until=24h; docker image prune -a -f --filter until=24h' >\/dev\/null 2>&1 &\); \[ "\$o" -eq 0 \]$/,
    );
    expect(rest.filter((a) => isProbe(a) && a[2] !== mod.stopStacksScript())).toHaveLength(1);
    // Only one ref check names the absent tree, whose branch is gone; the clean one is removed by git on the worker.
    expect(rest.filter((a) => a.join(" ").includes("A-2"))).toEqual([
      g("rev-parse", "--verify", "--quiet", "refs/heads/devd/A-2^{commit}"),
    ]);
    expect(rest).toContainEqual(g("worktree", "remove", "--force", pathOf("A-1")));
    expect(rest).toContainEqual(g("branch", "-D", "devd/A-1"));
  });

  check(
    "300 absent rows on one worker cost the probe, one branch check each and the clean-up",
    async () => {
      const seeds = Array.from({ length: 300 }, (_, i) => ({ card: `A-${i + 1}` }));
      const w = sweepWorld(seeds, present());
      const res = await w.run([VM]);
      expect(res).toEqual({ removed: [], warnings: [] });
      expect(w.execs()).toHaveLength(302);
      expect(w.left()).toEqual([]);
    },
  );

  check("a worker with a live session that did not answer the refresh is not asked", async () => {
    const other = "example-vm-9";
    const w = sweepWorld(
      [
        { card: "A-1" },
        { card: "A-2", machine: other },
        { card: "A-3", machine: other, status: "running" },
      ],
      present(),
    );
    const res = await w.run([VM]);
    expect(res.warnings).toEqual([]);
    // The probe, the branch check of the one absent row that was asked, and the clean-up.
    expect(w.execs().filter((a) => !isProbe(a))).toEqual([
      g("rev-parse", "--verify", "--quiet", "refs/heads/devd/A-1^{commit}"),
    ]);
    expect(w.execs()).toHaveLength(3);
    expect(w.left()).toEqual(["A-2", "A-3"]);
  });

  for (const power of ON)
    check(
      `an idle worker that is not in the refresh is swept (power ${power ?? "not recorded"})`,
      async () => {
        const w = sweepWorld([{ card: "A-1" }], present("A-1"), power);
        const res = await w.run([]);
        expect(res).toEqual({ removed: ["A-1"], warnings: [] });
        expect(w.execs().at(-1)?.[2]).toContain("docker image prune -a -f --filter until=24h");
        expect(w.left()).toEqual([]);
      },
    );

  for (const power of OFF)
    check(`an idle worker recorded as ${power} is not asked`, async () => {
      const w = sweepWorld([{ card: "A-1" }], present("A-1"), power);
      expect(await w.run([])).toEqual({ removed: [], warnings: [] });
      expect(w.execs()).toEqual([]);
      expect(w.left()).toEqual(["A-1"]);
    });

  check("a worker whose probe fails gets one warning and keeps its rows", async () => {
    const w = sweepWorld([{ card: "A-1" }, { card: "A-2" }], () => err(DOWN));
    const res = await w.run([VM]);
    expect(res.warnings).toEqual([`worktrees on ${VM} not cleaned: ${VM}: no route`]);
    // Only the probe is called: a worker that did not answer gets no clean-up call.
    expect(w.execs()).toHaveLength(1);
    expect(w.left()).toEqual(["A-1", "A-2"]);
  });

  check("the default branch is the worker clone's origin/HEAD", async () => {
    const master = "refs/remotes/origin/master";
    const unmergedLog = `${master}..refs/heads/devd/A-1`;
    const clone = (argv: readonly string[]) => {
      if (isProbe(argv)) return out(0, `${pathOf("A-1")}\n`);
      return argv.includes("symbolic-ref") ? out(0, `${master}\n`) : undefined;
    };
    const unmergedAnswer = (argv: readonly string[]) => {
      if (argv.includes("ls-remote")) return REFUSE;
      return out(0, argv.includes(unmergedLog) ? "abc one\n" : "");
    };
    const answer = (unmerged: boolean) => (argv: readonly string[]) =>
      clone(argv) ?? (unmerged ? unmergedAnswer(argv) : out(0));
    const merged = sweepWorld([{ card: "A-1" }], answer(false));
    expect((await merged.run([VM])).removed).toEqual(["A-1"]);
    expect(merged.execs()).toContainEqual(
      g("log", "--format=%h %s", `${master}..refs/heads/devd/A-1`),
    );
    const kept = sweepWorld([{ card: "A-1" }], answer(true));
    const res = await kept.run([VM]);
    expect(res.removed).toEqual([]);
    expect(res.warnings).toHaveLength(1);
    expect(kept.left()).toEqual(["A-1"]);
  });

  check("a worker clone with no origin/HEAD keeps the row with a warning", async () => {
    const w = sweepWorld([{ card: "A-1" }], (argv) => {
      if (isProbe(argv)) return out(0, `${pathOf("A-1")}\n`);
      return argv.includes("symbolic-ref") ? out(1) : out(0);
    });
    const res = await w.run([VM]);
    expect(res.removed).toEqual([]);
    expect(res.warnings).toEqual([
      "A-1: git symbolic-ref --quiet refs/remotes/origin/HEAD: exit 1",
    ]);
    expect(w.left()).toEqual(["A-1"]);
  });

  check(
    "a retained row, a card that did not land and a running Engineer stay; the idle stack is stopped",
    async () => {
      const w = sweepWorld(
        [
          { card: "A-1", retained: true, state: "In Progress" },
          { card: "A-2", landed: false },
          { card: "A-3", status: "running" },
        ],
        present("A-1", "A-2", "A-3"),
      );
      const res = await w.run([VM]);
      expect(res).toEqual({ removed: [], warnings: [] });
      // Only the stack of the card with a gone Engineer is stopped; the old code made no call here.
      // The orphan step protects the live session's directory and the retained row.
      expect(w.execs()).toEqual([
        ["sh", "-c", mod.stopStacksScript(), "sh", pathOf("A-2")],
        orphanOf("A-3", "A-1"),
      ]);
      expect(w.left()).toEqual(["A-1", "A-2", "A-3"]);
    },
  );

  const stopOf = (...cards: string[]) => [
    "sh",
    "-c",
    mod.stopStacksScript(),
    "sh",
    ...cards.map(pathOf),
  ];
  const orphanOf = (...cards: string[]) => [
    "sh",
    "-c",
    mod.orphanContainers(),
    "sh",
    ...cards.map(pathOf),
  ];

  for (const power of ON)
    check(
      `an idle worker with no leftover has its idle stack stopped (power ${power ?? "not recorded"})`,
      async () => {
        const w = sweepWorld([{ card: "A-2", landed: false }], present(), power);
        expect(await w.run([])).toEqual({ removed: [], warnings: [] });
        // The old code asked only probed or answered workers, so it made no call here.
        expect(w.execs()).toEqual([stopOf("A-2"), orphanOf()]);
      },
    );

  for (const power of OFF)
    check(`an idle worker recorded as ${power} gets no stop call`, async () => {
      const w = sweepWorld([{ card: "A-2", landed: false }], present(), power);
      await w.run([]);
      expect(w.execs()).toEqual([]);
    });

  const LIVE: readonly ("running" | "unreachable")[] = ["running", "unreachable"];
  for (const status of LIVE)
    check(`a worker with a ${status} session that did not answer gets no stop call`, async () => {
      const w = sweepWorld(
        [
          { card: "A-2", landed: false },
          { card: "B-1", landed: false, status },
        ],
        present(),
        "running",
      );
      await w.run([]);
      expect(w.execs()).toEqual([]);
    });

  check("a failed probe skips its worker; an idle worker beside it is still stopped", async () => {
    const other = "example-vm-9";
    const w = sweepWorld(
      [{ card: "A-1" }, { card: "C-1", machine: other, landed: false }],
      (argv) => (isProbe(argv) && argv.includes(pathOf("A-1")) ? err(DOWN) : out(0)),
    );
    const res = await w.run([]);
    expect(res.warnings).toEqual([`worktrees on ${VM} not cleaned: ${VM}: no route`]);
    const calls = w.execs();
    expect(calls).toContainEqual(stopOf("C-1"));
    expect(calls.filter((a) => a.includes(pathOf("A-1")))).toHaveLength(1);
  });

  check(
    "a found leftover and an unlanded idle card share one stop; a missing leftover is not named",
    async () => {
      const w = sweepWorld(
        [{ card: "A-1" }, { card: "A-2", landed: false }, { card: "A-3" }],
        present("A-1", "A-2"),
      );
      await w.run([VM]);
      expect(w.execs().filter((a) => a[2] === mod.stopStacksScript())).toEqual([
        stopOf("A-1", "A-2"),
      ]);
    },
  );

  check("stop calls on two workers run in parallel, each with a 50 s deadline", async () => {
    const other = "example-vm-9";
    let started = 0;
    let release = () => {};
    const both = new Promise<void>((r) => {
      release = r;
    });
    const seen: number[] = [];
    const hanging: Transport = {
      async exec(_machine, _argv, opts) {
        seen.push(opts.timeoutMs);
        started += 1;
        if (started === 2) release();
        // Each call ends only after both have started, as a deadline would end it.
        await both;
        return err({ kind: "timeout", timeoutMs: opts.timeoutMs });
      },
    };
    const w = sweepWorld(
      [
        { card: "A-2", landed: false },
        { card: "C-1", machine: other, landed: false },
      ],
      present(),
      "running",
      hanging,
    );
    const res = await w.run([]);
    // Two stop calls, then two orphan steps.
    expect(seen).toEqual([50_000, 50_000, 50_000, 50_000]);
    expect(res.warnings).toHaveLength(4);
    expect(res.warnings.every((x) => x.includes("not cleaned"))).toBe(true);
    // The sessions lock was released: a second run takes it again.
    started = 0;
    const again = await w.run([]);
    expect(again.warnings.some((x) => x.startsWith("worktrees not cleaned"))).toBe(false);
  });
});

describe("the orphan step on every worker", () => {
  const W1 = "example-vm-1";
  const W2 = "example-vm-2";
  type Live = { readonly machine: string; readonly cwd: string; readonly status?: "gone" };
  const ON_POWER: readonly ("running" | undefined)[] = ["running", undefined];
  const OFF_POWER: readonly ("stopped" | "stopping")[] = ["stopped", "stopping"];

  /** A store with one Engineer per entry and no landed leftover, and the sweep over a fake transport. */
  function world(sessions: readonly Live[]) {
    const events: Event[] = [];
    const s = store(events);
    for (const [i, x] of sessions.entries())
      s.insertSession({
        session_id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
        name: `eng:B-${i + 1}`,
        role: "engineer",
        card_id: `B-${i + 1}`,
        project: "p",
        machine: x.machine,
        runtime: "claude",
        handle: "h",
        cwd: x.cwd,
        status: x.status ?? "running",
        started_at: 1,
      });
    const t = fake(() => out(0), events);
    const run = (answered: readonly string[]) =>
      removeLandedWorktrees({
        store: s,
        git: noLocal,
        clock: new FakeClock(1_000),
        lockDir: join(tempDir("devd-wt-lock-"), "locks"),
        transport: t.transport,
        answered,
      });
    const calls = () =>
      events.flatMap((e): [string, readonly string[]][] => (e[0] === "exec" ? [[e[1], e[2]]] : []));
    return { s, run, calls };
  }

  check(
    "a busy worker that answered gets one orphan step that protects its live session",
    async () => {
      const w = world([
        { machine: W1, cwd: "/w/one" },
        { machine: W2, cwd: "/w/two" },
        { machine: "hq", cwd: "/w/hq" },
      ]);
      const res = await w.run([W1]);
      expect(res).toEqual({ removed: [], warnings: [] });
      // W2 has a live session and did not answer; HQ is never called.
      expect(w.calls()).toEqual([[W1, ["sh", "-c", mod.orphanContainers(), "sh", "/w/one"]]]);
      expect(w.calls()[0]?.[1][2]).not.toContain("prune");
    },
  );

  /** A worker whose last session is gone and whose last worktree row was removed. */
  function emptied(power?: "running" | "stopping" | "stopped") {
    const w = world([{ machine: W1, cwd: "/w/one", status: "gone" }]);
    w.s.recordWorktree({
      card_id: "B-1",
      machine: W1,
      path: "/w/one",
      branch: "devd/B-1",
      created_at: 1,
    });
    w.s.deleteWorktree("B-1", W1, "");
    if (power !== undefined)
      w.s.setMachinePower({ machine: W1, state: power, changed_at: 1, idle_polls: 0 });
    return w;
  }

  for (const power of ON_POWER)
    check(`an emptied worker gets one orphan step (power ${power ?? "not recorded"})`, async () => {
      const w = emptied(power);
      expect(await w.run([])).toEqual({ removed: [], warnings: [] });
      expect(w.calls()).toEqual([[W1, ["sh", "-c", mod.orphanContainers(), "sh"]]]);
    });

  for (const power of OFF_POWER)
    check(`an emptied worker recorded ${power} gets no call`, async () => {
      const w = emptied(power);
      await w.run([]);
      expect(w.calls()).toEqual([]);
    });

  check("a worker named only by its power record gets the orphan step", async () => {
    const w = world([]);
    w.s.setMachinePower({ machine: W2, state: "running", changed_at: 1, idle_polls: 0 });
    await w.run([]);
    expect(w.calls()).toEqual([[W2, ["sh", "-c", mod.orphanContainers(), "sh"]]]);
  });

  check("an orphan step killed at its limit is a warning", async () => {
    const w = world([]);
    w.s.setMachinePower({ machine: W2, state: "running", changed_at: 1, idle_polls: 0 });
    const t = fake(() => out(1));
    const res = await removeLandedWorktrees({
      store: w.s,
      git: noLocal,
      clock: new FakeClock(1_000),
      lockDir: join(tempDir("devd-wt-lock-"), "locks"),
      transport: t.transport,
      answered: [],
    });
    expect(res.warnings).toEqual([`orphan containers on ${W2} not cleaned: exit 1`]);
  });
});

describe("cleanupScript", () => {
  check(
    "busy and idle workers both start with the orphan step; only idle prunes images",
    async () => {
      for (const idle of [true, false]) {
        const script = mod.cleanupScript(idle);
        expect(script).toStartWith(mod.orphanContainers());
        expect(script).toContain("docker builder prune -f --filter until=24h");
        expect(script.includes("docker image prune")).toBe(idle);
      }
    },
  );
});
