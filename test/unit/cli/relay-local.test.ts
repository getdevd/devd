import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join, relative } from "node:path";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import type { RunOutput, RunRequest } from "../../../src/core/run.ts";
import { Store } from "../../../src/core/store.ts";
import * as client from "../../../src/sessions/codex/relay-client.ts";
import { withRelayMailbox } from "../../../src/sessions/codex/relay-worker.ts";
import { macosLaunch } from "../../../src/sessions/macos/launch.ts";
import type { SessionSpec } from "../../../src/sessions/runner.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { depsFor, homeWith, SESSION_ENV, SID } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

const CALL_MS = 60_000;

// The new modules are loaded here, so a checkout without them fails each test by assertion.
const relayModule = await import("../../../src/cli/relay.ts").catch(() => null);
const commandsModule = await import("../../../src/sessions/relay-commands.ts").catch(() => null);

/** The module, or a failed assertion when it does not exist. */
function loaded<T>(module: T | null): T {
  if (module === null) {
    expect(module).not.toBeNull();
    throw new Error("unreachable");
  }
  return module;
}

const relayCommand = (...args: Parameters<NonNullable<typeof relayModule>["relayCommand"]>) =>
  loaded(relayModule).relayCommand(...args);
const relayThrough = (...args: Parameters<NonNullable<typeof relayModule>["relayThrough"]>) =>
  loaded(relayModule).relayThrough(...args);
const isRelayCommand = (argv: string[]) => loaded(commandsModule).isRelayCommand(argv);
const relayCall = (...args: Parameters<typeof client.relayCall>) => client.relayCall(...args);
const localRelayCall = (...args: Parameters<NonNullable<typeof client.localRelayCall>>) => {
  expect(client.localRelayCall).toBeDefined();
  return client.localRelayCall(...args);
};

/** A standalone home, a worktree, a private git folder with its record, and a running session. */
function world(clock: FakeClock, gitFile?: (gitDir: string) => string) {
  const home = homeWith({});
  const locks = join(home, ".devd", "locks");
  const staging = join(home, "staging");
  const worktree = join(home, "work");
  for (const dir of [locks, staging, worktree, join(worktree, "ok")]) mkdirSync(dir);
  // A worktree .git is a file that names a git folder outside the worktree.
  const gitDir = join(home, "gitdir");
  mkdirSync(gitDir);
  writeFileSync(join(worktree, ".git"), gitFile?.(gitDir) ?? `gitdir: ${gitDir}\n`);
  writeFileSync(
    join(locks, `codex-staging-${SID}.json`),
    JSON.stringify({ worktree, directory: staging, branch: "devd/MOX-1", head: "a".repeat(40) }),
  );
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  try {
    opened.value.insertSession({
      session_id: SID,
      name: "eng:MOX-1",
      role: "engineer",
      card_id: "MOX-1",
      project: "devd",
      machine: "hq",
      runtime: "claude",
      handle: SID,
      cwd: worktree,
      status: "running",
      started_at: clock.now(),
      secret_hash: hashSessionSecret(SESSION_ENV.DEVD_SESSION_SECRET),
      launch_runner: "claude",
    });
  } finally {
    opened.value.close();
  }
  return { home, worktree, staging, gitDir };
}

type World = ReturnType<typeof world>;

const output = (stdout: string, exitCode = 0): RunOutput => ({
  pid: 1,
  exitCode,
  signal: null,
  timedOut: false,
  stdout,
  stderr: "",
  truncated: false,
  durationMs: 1,
});

/** A promise that an outside call settles. */
function deferred() {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** Real file system round trips: the relay's reader gets turns to run, with no timer. */
async function settle(directory: string) {
  for (let i = 0; i < 40; i++) await readdir(directory);
}

/** What the stand-in program of `drive` gets. */
type Program = {
  readonly mailbox: string;
  readonly clock: FakeClock;
  /** The environment of the program: the session and the mailbox. */
  readonly env: Record<string, string>;
  readonly w: World;
};

/**
 * Runs `relayCommand` around an in-process program. Every child request goes to `exec`,
 * which records it; no process starts.
 */
async function drive(
  program: (given: Program) => Promise<number>,
  exec: (request: RunRequest) => Promise<RunOutput> = async (request) =>
    output(`child ${request.args?.join(" ")}\n`),
  gitFile?: (gitDir: string) => string,
) {
  const clock = new FakeClock(0);
  const w = world(clock, gitFile);
  const started: RunRequest[] = [];
  let errText = "";
  const base = depsFor(
    {
      home: w.home,
      cwd: w.worktree,
      clock,
      env: { ...SESSION_ENV, HOME: w.home, PATH: "/usr/bin:/bin", DEVD_CODEX_ENGINEER: "1" },
    },
    () => {},
    (t) => {
      errText += t;
    },
  );
  const deps = {
    ...base,
    exec: async (request: RunRequest) => {
      started.push(request);
      return ok(await exec(request));
    },
  };
  const code = await relayCommand(["--path-prefix", "/wrapper", "--", "stand-in"], deps, {
    command: ["devd"],
    reconcile: async () => ok("equal"),
    program: (mailbox, signal) =>
      program({ mailbox, clock, w, env: { ...SESSION_ENV, DEVD_RELAY_DIRECTORY: mailbox } }).then(
        (c) => c,
        () => (signal.aborted ? 130 : 1),
      ),
  });
  return { code, errText, started, w };
}

const ask = (given: Program, args: string[], cwd: string) =>
  localRelayCall(given.mailbox, given.clock)({ args, cwd, timeoutMs: CALL_MS });

describe("the client side", () => {
  test.each([
    [["tell", "em", "hi"]],
    [["verify", "--card", "C"]],
    [["stuck", "x"]],
    [["done", "--card", "C"]],
  ])("`%p` goes to the relay with the working directory, and nothing runs here", async (argv) => {
    let out = "";
    const r = await drive(
      async ({ clock, env, w }) => {
        const local = depsFor(
          { home: tempDir(), cwd: w.worktree, clock, env },
          (t) => {
            out += t;
          },
          () => {},
        );
        return main(argv, local);
      },
      async (request) => output(`child ${request.args?.join(" ")}\n`, 7),
    );
    expect(r.started).toHaveLength(1);
    expect(r.started[0]?.args).toEqual(argv);
    expect(r.started[0]?.cwd).toBe(r.w.worktree);
    expect(out).toBe(`child ${argv.join(" ")}\n`);
    expect(r.code).toBe(7);
  });

  test.each([
    [["hook", "pre-tool"]],
    [["relay", "--", "claude"]],
    [["tap-junit", "x"]],
    [["needs", "add", "x"]],
    [["owner-need", "add", "c", "x"]],
  ])("`%p` is not sent: it runs in the sandbox", async (argv) => {
    let files: string[] = ["unset"];
    let answer: number | null = -1;
    const r = await drive(async ({ mailbox, clock, env }) => {
      answer = await relayThrough(argv, { env, cwd: "/w", clock, out: () => {}, err: () => {} });
      files = readdirSync(mailbox);
      return 0;
    });
    expect(answer).toBeNull();
    expect(files).toEqual([]);
    expect(r.started).toEqual([]);
  });

  test("without the variable nothing is sent", async () => {
    const out = await relayThrough(["tell", "em", "hi"], {
      env: {},
      cwd: "/w",
      clock: new FakeClock(0),
      out: () => {},
      err: () => {},
    });
    expect(out).toBeNull();
  });

  test("the list has the commands of the card and no command that runs a caller's line", () => {
    for (const argv of [
      ["card", "show", "A-1"],
      ["card", "comment", "A-1", "t"],
      ["gap", "resource", "add", "k", "n"],
      ["proof", "record"],
      ["staging", "receipt"],
      ["followup", "add", "x"],
    ])
      expect(isRelayCommand(argv)).toBe(true);
    for (const argv of [
      ["tap-junit", "x"],
      ["card", "reproduce", "A-1"],
      ["card"],
      ["needs", "add"],
      ["owner-need", "add"],
      ["config", "set", "a", "b"],
      ["hook", "x"],
      ["relay"],
      ["done-cleanup"],
    ])
      expect(isRelayCommand(argv)).toBe(false);
  });
});

describe("the relay", () => {
  test("it refuses what it must refuse, and starts no child for it", async () => {
    let answers: Record<string, boolean> = {};
    const r = await drive(async (given) => {
      const work = given.w.worktree;
      const own = join(work, "own");
      mkdirSync(join(own, ".git"), { recursive: true });
      mkdirSync(join(own, "deep"));
      const outside = tempDir();
      const cases: [string, string[], string][] = [
        ["tap", ["tap-junit", "x"], work],
        ["reproduce", ["card", "reproduce", "A-1"], work],
        ["needs", ["needs", "add", "x"], work],
        ["owner", ["owner-need", "add", "c", "x"], work],
        ["config", ["config", "set", "a", "b"], work],
        ["outside", ["tell", "em", "x"], outside],
        ["own", ["tell", "em", "x"], own],
        ["deep", ["tell", "em", "x"], join(own, "deep")],
        ["repo", ["review", "--repo", "/x"], work],
        ["cwd", ["review", "raise-cap", "--cwd=/x"], work],
        ["inside", ["tell", "em", "ok"], join(work, "ok")],
      ];
      for (const [name, args, cwd] of cases)
        answers = { ...answers, [name]: (await ask(given, args, cwd)).ok };
      return 0;
    });
    expect(r.code).toBe(0);
    expect(answers).toEqual({
      tap: false,
      reproduce: false,
      needs: false,
      owner: false,
      config: false,
      outside: false,
      own: false,
      deep: false,
      repo: false,
      cwd: false,
      inside: true,
    });
    // Only the control request started a child.
    expect(r.started.map((s) => s.args)).toEqual([["tell", "em", "ok"]]);
    const child = r.started[0];
    expect(child?.cwd).toBe(join(r.w.worktree, "ok"));
    // The child keeps the session identity and has no relay or Codex marker.
    expect(child?.env?.DEVD_SESSION_ID).toBe(SID);
    expect(child?.env?.DEVD_CODEX_ENGINEER).toBeUndefined();
    expect(child?.env?.DEVD_RELAY_DIRECTORY).toBeUndefined();
    expect(child?.env?.PATH).toBe("/usr/bin:/bin");
    // Git is bound to the git folder seen at the start, so a later .git swap is not read.
    expect(child?.env?.GIT_DIR).toBe(r.w.gitDir);
    expect(child?.env?.GIT_WORK_TREE).toBe(r.w.worktree);
    expect(child?.env?.GIT_CONFIG_KEY_0).toBe("safe.bareRepository");
    expect(child?.env?.GIT_CONFIG_VALUE_0).toBe("explicit");
  });

  test("output above 2 MiB comes back whole, and a cut output is an error", async () => {
    const big = "x".repeat(3 * 1024 * 1024);
    let out = "";
    let code = -1;
    await drive(
      async ({ clock, env, w }) => {
        const deps = depsFor(
          { home: tempDir(), cwd: w.worktree, clock, env },
          (t) => {
            out += t;
          },
          () => {},
        );
        code = await main(["messages", "s"], deps);
        return 0;
      },
      async () => output(big),
    );
    expect(code).toBe(0);
    expect(out).toHaveLength(big.length);
  });

  test("a relative gitdir entry works, and a git folder inside the worktree is refused", async () => {
    const answers: Record<string, boolean> = {};
    const relativeRun = await drive(
      async (given) => {
        answers.relative = (await ask(given, ["tell", "em", "a"], given.w.worktree)).ok;
        return 0;
      },
      undefined,
      (gitDir) => `gitdir: ${relative(join(gitDir, "..", "work"), gitDir)}\n`,
    );
    expect(relativeRun.started[0]?.env?.GIT_DIR).toBe(relativeRun.w.gitDir);
    await drive(
      async (given) => {
        mkdirSync(join(given.w.worktree, "inner"));
        answers.inside = (await ask(given, ["tell", "em", "b"], given.w.worktree)).ok;
        return 0;
      },
      undefined,
      () => "gitdir: ./inner\n",
    );
    expect(answers).toEqual({ relative: true, inside: false });
  });

  test("a changed .git of the worktree root refuses every later request", async () => {
    const answers: boolean[] = [];
    const r = await drive(async (given) => {
      const work = given.w.worktree;
      answers.push((await ask(given, ["tell", "em", "before"], work)).ok);
      // The root `.git` folder is replaced by a file.
      renameSync(join(work, ".git"), join(work, ".git-old"));
      writeFileSync(join(work, ".git"), "gitdir: /elsewhere\n");
      answers.push((await ask(given, ["tell", "em", "after"], work)).ok);
      return 0;
    });
    expect(answers).toEqual([true, false]);
    expect(r.started.map((s) => s.args)).toEqual([["tell", "em", "before"]]);
  });

  test("it runs four requests at once and starts a fifth when one ends", async () => {
    const holds = Array.from({ length: 5 }, () => deferred());
    const heldStarts: number[] = [];
    let running = 0;
    let most = 0;
    const fourth = deferred();
    const fifth = deferred();
    let second = "";
    const r = await drive(
      async (given) => {
        const work = given.w.worktree;
        const first = ask(given, ["tell", "em", "hold", "0"], work);
        // A second request is answered while the first still runs.
        const quick = await ask(given, ["tell", "em", "fast"], work);
        second = quick.ok ? quick.value.stdout : "";
        const rest = [1, 2, 3, 4].map((n) => ask(given, ["tell", "em", "hold", String(n)], work));
        await fourth.promise;
        // The reader gets turns, and the fifth request still does not start.
        await settle(given.mailbox);
        expect(heldStarts).toHaveLength(4);
        holds[0]?.resolve();
        await fifth.promise;
        for (const hold of holds) hold.resolve();
        const all = await Promise.all([first, ...rest]);
        return all.every((a) => a.ok) ? 0 : 1;
      },
      async (request) => {
        const args = request.args ?? [];
        if (args[2] !== "hold") return output(`child ${args.join(" ")}\n`);
        const n = Number(args[3]);
        heldStarts.push(n);
        most = Math.max(most, ++running);
        if (heldStarts.length === 4) fourth.resolve();
        if (heldStarts.length === 5) fifth.resolve();
        await holds[n]?.promise;
        running--;
        return output("held\n");
      },
    );
    expect(r.code).toBe(0);
    expect(second).toBe("child tell em fast\n");
    expect(heldStarts).toHaveLength(5);
    expect(most).toBe(4);
  });

  test("a renamed mailbox with a new folder at its path stops the relay", async () => {
    let answered = false;
    const r = await drive(async ({ mailbox, clock, w }) => {
      renameSync(mailbox, `${mailbox}.old`);
      mkdirSync(mailbox);
      const id = randomUUID();
      writeFileSync(
        join(mailbox, `${id}.request`),
        JSON.stringify({ args: ["tell", "em", "x"], cwd: w.worktree, timeoutMs: CALL_MS }),
      );
      // The relay stops and ends this program; it never sees an answer.
      for (let i = 0; i < 200; i++) {
        if (readdirSync(mailbox).includes(`${id}.response`)) answered = true;
        await clock.sleep(50);
        await settle(`${mailbox}.old`);
      }
      return 0;
    });
    expect(r.code).toBe(1);
    expect(r.errText).toContain("not the folder that was opened");
    expect(r.started).toEqual([]);
    expect(answered).toBe(false);
  });
});

const ID = "0b6c2a51-6d1e-4b8e-9a43-2f7c1d2e9f10";
const specOf = (role: "engineer" | "em"): SessionSpec => ({
  target: role === "engineer" ? { role, card: LinearId.parse("A-1") } : { role },
  cwd: "/repo/.devd/worktrees/A-1",
  extraWritable: [],
  rolePromptFile: "/home/u/.devd/roles/engineer.md",
  firstMessage: "Start card A-1.",
  sessionId: ID,
  env: { HOME: "/Users/u", PATH: "/usr/bin:/bin" },
  tools: { mcpServers: {}, allowedTools: [] },
});

describe("the launches", () => {
  const sandbox = { gitFolder: "/locks/private", gitBin: "/locks/git-bin" };

  test("a sandboxed Engineer starts devd relay before claude, with no wrapper folder in PATH", () => {
    for (const membersPath of [undefined, "/locks/members"]) {
      const plan = macosLaunch(specOf("engineer"), {
        sessionId: ID,
        model: "m",
        sandbox,
        ...(membersPath === undefined ? {} : { membersPath }),
      });
      expect(plan.args.join(" ")).toContain("devd relay --path-prefix /locks/git-bin -- claude");
      expect(plan.env.PATH?.split(":")).not.toContain(sandbox.gitBin);
    }
  });

  test("every other launch is as before", () => {
    for (const plan of [
      macosLaunch(specOf("em"), { sessionId: ID, model: "m", sandbox }),
      macosLaunch(specOf("engineer"), { sessionId: ID, model: "m" }),
    ]) {
      expect(plan.args.join(" ")).not.toContain("relay");
      expect(plan.args).toContain("claude");
    }
  });

  test.skipIf(process.platform !== "linux")(
    "codex-relay still reads its mailbox through the open folder, one request at a time",
    async () => {
      const clock = new FakeClock(0);
      const staging = tempDir();
      const started: string[] = [];
      const gates = [deferred(), deferred()];
      const firstStarted = deferred();
      let running = 0;
      let most = 0;
      const call = async (args: readonly string[]) => {
        started.push(args.join(" "));
        most = Math.max(most, ++running);
        if (started.length === 1) firstStarted.resolve();
        await gates[started.length - 1]?.promise;
        running--;
        return ok(output("hq"));
      };
      const code = await withRelayMailbox(
        staging,
        call,
        () => true,
        clock,
        async (mailbox) => {
          const client = relayCall(mailbox, clock);
          const replies = Promise.all([
            client(["tell", "em", "a"], { timeoutMs: CALL_MS }),
            client(["tell", "em", "b"], { timeoutMs: CALL_MS }),
          ]);
          await firstStarted.promise;
          await settle(mailbox);
          expect(started).toHaveLength(1);
          for (const gate of gates) gate.resolve();
          return (await replies).every((reply) => reply.ok) ? 0 : 1;
        },
      );
      expect(code).toBe(0);
      expect(started).toHaveLength(2);
      expect(most).toBe(1);
    },
  );
});
