import { expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { hqCommitDeployed } from "../../../src/cli/tick.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { type RunDeps, type RunRequest, run } from "../../../src/core/run.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { createClaudeRunner } from "../../../src/sessions/claude/runner.ts";
import { UNKNOWN_WINDOW_VAR } from "../../../src/tick/verify-landed.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { exec } from "../../helpers/cli.ts";
import { pinnedHq } from "../../helpers/disk-guard.ts";
import { childEnv } from "../../helpers/env.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tagInstalledRelease } from "../../helpers/installed-release.ts";
import { addLiveTl } from "../../helpers/live-tl.ts";
import { fakeProbe, whichAll } from "../../helpers/preflight.ts";
import { realClock } from "../../helpers/race.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const GIT_ENV = {
  GIT_AUTHOR_NAME: "fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
};
const GIT_STEP_MS = 4_000;
const MIN = 60_000;
setDefaultTimeout(50_000);

const git = async (cwd: string, ...args: string[]) => {
  const res = await exec({
    cmd: "git",
    args,
    purpose: "test: fixture git",
    timeoutMs: GIT_STEP_MS,
    cwd,
    env: childEnv(cwd, GIT_ENV),
  });
  if (res.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${res.stderr}`);
  return res.stdout.trim();
};

/** What each stub does besides recording its call; claude and tmux run, as the real ones would. */
const STUB_BODIES: Readonly<Record<string, string>> = {
  // Options of the unit are read; the command after `--` runs in the unit's directory, as
  // systemd-run does, with `$$` read as `$`. The environment came from the caller, as
  // `--setenv NAME` takes it.
  "systemd-run": `while [ $# -gt 0 ]; do
  case "$1" in
    --working-directory) cd "$2"; shift 2 ;;
    --unit|--description|--setenv) shift 2 ;;
    --) shift; break ;;
    *) shift ;;
  esac
done
n=$#
while [ "$n" -gt 0 ]; do
  a=$1; shift; n=$((n - 1))
  set -- "$@" "$(printf '%s' "$a" | sed 's/\\$\\$/$/g')"
done
exec "$@"`,
  // The detached session runs its command in the directory `-c` names, and ends with it.
  tmux: `while [ $# -gt 0 ]; do
  case "$1" in
    -c) cd "$2"; shift 2 ;;
    --) shift; break ;;
    *) shift ;;
  esac
done
exec "$@"`,
  // The receipt of a started session: its card, role, verifier flag and directory.
  claude: `[ "$1" = "--version" ] && exit 0
echo "claude-started card=$DEVD_CARD role=$DEVD_ROLE verifier=$DEVD_VERIFIER cwd=$PWD" >> @LOG@`,
  systemctl: "",
};

/**
 * Stub claude, systemctl, systemd-run and tmux in the temp home. Each records its argv on one
 * line of a log; systemd-run and tmux then run the command they were given, so the verifier
 * command line really executes down to the stub claude, which writes a startup receipt.
 * No model starts. `exec` runs the real process runner with a stub name resolved to its file
 * in the home, as if that folder came first on PATH.
 */
function stubTools(home: string) {
  const bin = join(home, ".local", "bin");
  const log = join(home, "stub-calls.log");
  mkdirSync(bin, { recursive: true });
  writeFileSync(log, "");
  for (const [name, body] of Object.entries(STUB_BODIES)) {
    const path = join(bin, name);
    writeFileSync(
      path,
      `#!/bin/sh\necho "${name} $*" | head -n 1 >> '${log}'\n${body.replaceAll("@LOG@", `'${log}'`)}\n`,
    );
    chmodSync(path, 0o755);
  }
  return {
    calls: () =>
      readFileSync(log, "utf8")
        .split("\n")
        .filter((l) => l !== ""),
    exec: (req: RunRequest, d: RunDeps) =>
      run(
        {
          ...req,
          cmd: req.cmd in STUB_BODIES ? join(bin, req.cmd) : req.cmd,
          timeoutMs: req.timeoutMs,
        },
        d,
      ),
  };
}

const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review", type: "started" },
  { id: "s-done", name: "Done", type: "completed" },
];
const TEXT =
  "## Acceptance criteria\n\nC1 | kind: unit | assert: Local.\nC2 | kind: post-deploy | actor: verifier | host: hq | output: /var/proofs/out.txt | assert: Live on HQ.\n   host: hq\n   run: x\n   pass: y\n";

/** A temp devd home with one landed card, a real git origin and clone, and the real tick. */
async function setup(failFetch: boolean, cards: readonly string[] = ["A-1"]) {
  const remote = tempDir();
  await git(remote, "init", "-q", "-b", "main");
  await git(remote, "commit", "-q", "--allow-empty", "-m", "first");
  const repo = tempDir();
  await git(repo, "clone", "-q", remote, ".");
  await git(remote, "commit", "-q", "--allow-empty", "-m", "landed");
  const commit = await git(remote, "rev-parse", "HEAD");
  await git(repo, "fetch", "-q", "--no-tags");
  if (failFetch) await git(repo, "remote", "set-url", "origin", "/nonexistent/remote.git");
  mkdirSync(join(repo, ".devd"), { recursive: true });
  writeFileSync(
    join(repo, ".devd", "config.json"),
    JSON.stringify({
      lint: ["true"],
      test: ["true"],
      test_report: "junit.xml",
      pmv_environment: { name: "devd", installed: true },
    }),
  );
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "claude-opus-5-5",
      machines: { hq: pinnedHq(4) },
      hq_verifier_slots: 2,
      connections: {
        c: {
          kind: "linear",
          workspace: "w",
          team: "A",
          api_key_env: "K",
          states: {
            ready: "Todo",
            in_progress: "In Progress",
            in_review: "In Review",
            done: "Done",
          },
        },
      },
      projects: { p: { repo, connection: "c" } },
    }),
  );
  const clock = new FakeClock(1_800_000_000_000);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.saveCardText({
    card_id: LinearId.parse("A-1"),
    connection: "c",
    title: "T",
    description: TEXT,
    saved_at: 1,
  });
  for (const name of cards) {
    store.saveCardText({
      card_id: LinearId.parse(name),
      connection: "c",
      title: "T",
      description: TEXT,
      saved_at: 1,
    });
    const card = CardId.parse(name);
    store.recordMerge({ card_id: card, repo, merge_time: clock.now() - 1, card_class: "1-3" });
    store.appendEvent("card.landed", { card: name, connection: "c", seq: 1, commit, repos: [] });
    store.recordLanding(card, commit);
    const eng = crypto.randomUUID();
    store.insertSession({
      session_id: eng,
      name: `eng:${name}`,
      role: "engineer",
      card_id: name,
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: eng,
      cwd: home,
      status: "running",
      started_at: 1_000,
    });
    store.recordSessionExit(eng, null);
  }
  const stub = addLiveTl(store, ["p"], clock.now(), new StubRunner());
  const tracker = new FakeTracker(STATES);
  for (const name of cards) tracker.put(name, "In Review", "T", TEXT);
  const starve = { on: false, fired: false };
  const run = gitRunner({
    clock: realClock,
    logger: new MemoryLogger(realClock),
    env: childEnv("/", GIT_ENV),
  });
  // A new lookup for each read, as the tick makes one for each pass.
  const realTag = (...a: Parameters<ReturnType<typeof hqCommitDeployed>>) =>
    hqCommitDeployed((req) => run({ ...req, timeoutMs: GIT_STEP_MS }))(...a);
  const stubs = stubTools(home);
  const deps: CliDeps = {
    clock,
    env: {
      HOME: home,
      PATH: "/usr/local/bin:/usr/bin:/bin",
      K: "key",
      [UNKNOWN_WINDOW_VAR]: String(2 * MIN),
    },
    version: "1.0.0",
    cwd: "/nonexistent",
    out: () => {},
    err: () => {},
    tracker: fakeFactory({ c: tracker }).factory,
    reviewer: () => {
      throw new Error("no reviewer");
    },
    verifyResults: storedVerifyResults,
    which: whichAll,
    probe: fakeProbe(),
    preflightFailures: async () => [],
    // The real spawn code starts the session through the real Claude runner and the real
    // process runner. The stub executables first on PATH record each call and start no model.
    runner: (d) => {
      const real = createClaudeRunner({ ...d, exec: stubs.exec });
      return Object.assign(Object.create(stub), { start: real.start.bind(real) });
    },
    git: gitRunner,
    codeHost: () => {
      throw new Error("no code host");
    },
    readStdin: async () => "",
    tick: {
      seams: {
        scan: async () => ({ exitCode: 0, stdout: JSON.stringify({ rows: [] }), stderr: "" }),
        // The installed devd on PATH is the one the tag read asks about; the fixture's tag is v1.0.0.
        installedVersion: async () => "1.0.0",
        // The real lookup; once, a slow answer uses the rest of the pass budget.
        deployed: async (...a) => {
          const found = await realTag(...a);
          if (starve.on && !starve.fired) {
            starve.fired = true;
            clock.advance(151_000);
          }
          return found;
        },
      },
    },
  };
  const tick = async () => {
    const code = await main(["tick"], deps);
    clock.advance(MIN);
    return code;
  };
  const errors = () => store.eventsOfKind("tick.error").map((e) => JSON.stringify(e.data));

  const toldEm = () => {
    // The alarm is the open blocker of the card for its TL.
    return store
      .listBlockers()
      .filter((b) => b.detail.startsWith("pmv A-1"))
      .map((b) => ({ text: b.detail }));
  };
  return { remote, repo, commit, calls: stubs.calls, starve, toldEm, tick, errors, store };
}

test("the real tick: no tag is unknown and alarms once; the tag, once published, starts the verifier", async () => {
  const f = await setup(false);
  for (let i = 0; i < 4; i++) await f.tick();
  expect(f.calls()).toHaveLength(0);
  expect(f.errors().join("\n")).toContain("(unknown)");
  const em = f.toldEm();
  expect(em).toHaveLength(1);
  expect(em[0]?.text).toContain(f.commit);
  expect(f.store.eventsOfKind("verify.unknown-told")).toHaveLength(1);
  await git(f.remote, "tag", "-a", "-m", "v", "v1.0.0", f.commit);
  // The spawn process reads the version of the devd on PATH: its tag must hold the landed commit too.
  await tagInstalledRelease(f.remote, f.commit);
  await f.tick();
  // The real spawn code ran: one systemd-run launch for the verifier session of this card.
  const runs = f.calls().filter((l) => l.startsWith("systemd-run "));
  expect(runs).toHaveLength(1);
  expect(runs[0]).toContain("--description devd session ver:A-1");
  expect(runs[0]).toContain("--working-directory");
  expect(f.calls()).toContain("claude --version");
  // The command of the unit ran to the stub claude: it started in the verifier checkout.
  const started = f.calls().filter((l) => l.startsWith("claude-started "));
  expect(started).toHaveLength(1);
  expect(started[0]).toContain("card=A-1 role=engineer verifier=1");
  expect(started[0]).toMatch(/cwd=\S*\/\.devd\/verifier\/A-1-1$/);
  expect(f.store.eventsOfKind("verify.started")).toHaveLength(1);
  expect(f.store.runningSessions().filter((r) => r.verifier === true)).toHaveLength(1);
  expect(f.errors().join("\n")).not.toContain("no session row");
  expect(f.store.eventsOfKind("verify.unknown-told")).toHaveLength(1);
});

test("the real tick: a failed fetch of origin starts no verifier and names the hint", async () => {
  const f = await setup(true);
  for (let i = 0; i < 4; i++) await f.tick();
  const errors = f.errors().join("\n");
  expect(errors).toContain("git fetch origin failed");
  expect(errors).toContain("run git fetch in the repo");
  expect(f.calls()).toHaveLength(0);
});

test("the real tick: a read that the pass budget cancelled is not unknown; the next pass starts the verifier", async () => {
  const f = await setup(false, ["A-1", "A-2"]);
  await git(f.remote, "tag", "-a", "-m", "v", "v1.0.0", f.commit);
  // The spawn process reads the version of the devd on PATH: its tag must hold the landed commit too.
  await tagInstalledRelease(f.remote, f.commit);
  f.starve.on = true;
  await f.tick();
  // The slow first read (A-1) used the pass budget; the read of A-2 never ran. It is no answer:
  // not unknown, so no unknown-read state starts for it.
  expect(f.store.eventsOfKind("verify.started")).toHaveLength(0);
  const second = f.errors().filter((e) => e.includes('"card":"A-2"'));
  expect(second.join("\n")).not.toContain("(unknown)");
  const unknownCards = f.store.eventsOfKind("verify.unknown-read").map((e) => e.data.card);
  expect(unknownCards).not.toContain("A-2");
  f.starve.on = false;
  await f.tick();
  // The card whose read was cancelled now reads yes and its verifier starts.
  const started = f.store.eventsOfKind("verify.started").map((e) => e.data.card);
  expect(started).toContain("A-2");
});
