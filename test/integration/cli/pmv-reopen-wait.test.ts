/**
 * The program that DEVD_TEST_BINARY names runs `pmv reopen` and then `tick` on a disposable devd
 * home. The card landed and its verifier was stopped for a wait with time left. The tick closes
 * that stop with the reason `reopened` and starts a new verifier for the same landing. The agent
 * program is a stand-in that records its start.
 */
import { expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { realCliDeps } from "../../../src/cli/deps.ts";
import { runtimeWiring } from "../../../src/cli/main.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { pinnedHq } from "../../helpers/disk-guard.ts";
import { childEnv } from "../../helpers/env.ts";
import { gitIn } from "../../helpers/git-in.ts";
import { realClock } from "../../helpers/race.ts";
import { tempDir } from "../../helpers/tmp.ts";

setDefaultTimeout(20_000);
const HOUR = 3_600_000;
const GIT_ENV = {
  GIT_AUTHOR_NAME: "fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
};
const TEXT =
  "## Acceptance criteria\n\nC1 | kind: unit | assert: Local.\nC2 | kind: post-deploy | actor: verifier | host: hq | output: /var/proofs/out.txt | assert: Live on HQ.\n   host: hq\n   run: x\n   pass: y\n";

/** The detached unit and the terminal run the command they are given; the agent stand-in records its start. */
const STUBS: Readonly<Record<string, string>> = {
  "systemd-run": `while [ $# -gt 0 ]; do
  case "$1" in
    --working-directory) cd "$2"; shift 2 ;;
    --unit) unit="$2"; mkdir -p "$HOME/units"; : > "$HOME/units/$2"; shift 2 ;;
    --description|--setenv) shift 2 ;;
    --) shift; doubled=1; break ;;
    sh) break ;;
    *) shift ;;
  esac
done
# systemd reads a doubled dollar sign as one: the words after the double dash are given so.
if [ -n "$doubled" ]; then
  n=$#
  while [ "$n" -gt 0 ]; do
    a=$1; shift; n=$((n - 1))
    set -- "$@" "$(printf '%s' "$a" | sed 's/\\$\\$/$/g')"
  done
fi
# A start unit ends with its command; a session unit stays active.
case "$unit" in
  devd-start-*)
    ( "$@"; rm -f "\${HOME:?}/units/\${unit:?}" ) >/dev/null 2>&1 </dev/null &
    exit 0 ;;
esac
exec "$@"`,
  tmux: `# The server pid that the box slot keeps: init is always alive.
case "$3" in
  display-message) echo 1; exit 0 ;;
  has-session) exit 0 ;;
esac
while [ $# -gt 0 ]; do
  case "$1" in
    -c) cd "$2"; shift 2 ;;
    --) shift; break ;;
    *) shift ;;
  esac
done
exec "$@"`,
  claude: `[ "$1" = "--version" ] && { echo 1.0.0; exit 0; }
[ "$1" = auth ] && { echo '{"loggedIn":true,"authMethod":"claude.ai"}'; exit 0; }
echo "claude-started card=$DEVD_CARD verifier=$DEVD_VERIFIER" >> @LOG@`,
  loginctl: "echo Linger=yes",
  // A unit is active once systemd-run made it; an older stopped session has none.
  systemctl: `unit="$3"
active=inactive
[ -e "$HOME/units/$unit" ] && active=active
case "$2" in
  is-active) echo "$active"; [ "$active" = active ] ;;
  show) [ "$3" = -p ] && { echo 1; exit 0; }
    printf 'LoadState=loaded\\nActiveState=%s\\nJob=\\n' "$active" ;;
esac`,
};

let restoreEnv = (): void => {};
test("pmv reopen and then tick close the wait stop of the verifier and start a new one", async () => {
  const home = tempDir();
  const bin = join(home, ".local", "bin");
  const log = join(home, "stub-calls.log");
  mkdirSync(bin, { recursive: true });
  writeFileSync(log, "");
  for (const [name, body] of Object.entries(STUBS)) {
    const path = join(bin, name);
    writeFileSync(path, `#!/bin/sh\n${body.replaceAll("@LOG@", `'${log}'`)}\n`);
    chmodSync(path, 0o755);
  }
  // The devd on the session PATH runs the source of this checkout: a detached call needs no built binary.
  const entry = fileURLToPath(new URL("../../../src/cli/main.ts", import.meta.url));
  writeFileSync(join(bin, "devd"), `#!/bin/sh\nexec '${process.execPath}' '${entry}' "$@"\n`);
  chmodSync(join(bin, "devd"), 0o755);

  // A real clone of a real origin: the verifier checkout is made from it.
  const remote = tempDir();
  await gitIn(remote, "init", "-q", "-b", "main");
  await gitIn(remote, "commit", "-q", "--allow-empty", "-m", "first");
  const repo = tempDir();
  await gitIn(repo, "clone", "-q", remote, ".");
  await gitIn(remote, "commit", "-q", "--allow-empty", "-m", "landed");
  const commit = (await gitIn(remote, "rev-parse", "HEAD")).trim();
  await gitIn(repo, "fetch", "-q", "--no-tags");

  // The landed environment shows the commit: a local server answers the version read.
  const server = Bun.serve({ port: 0, fetch: () => new Response(commit) });
  try {
    mkdirSync(join(repo, ".devd"), { recursive: true });
    writeFileSync(
      join(repo, ".devd", "config.json"),
      JSON.stringify({
        lint: ["true"],
        test: ["true"],
        test_report: "junit.xml",
        pmv_environment: {
          name: "local",
          base_url: `http://127.0.0.1:${server.port}`,
          version_path: "/version",
        },
      }),
    );
    mkdirSync(join(home, ".devd"));
    // The tracker is one file: the test sends no request to a tracker.
    const trackerFile = join(home, "tracker.json");
    writeFileSync(
      trackerFile,
      JSON.stringify({
        id_prefix: "A",
        states: [
          { id: "s-todo", name: "Todo" },
          { id: "s-progress", name: "In Progress" },
          { id: "s-review", name: "In Review" },
          { id: "s-done", name: "Done", type: "completed" },
        ],
        cards: [{ id: "A-1", title: "T", state: "In Review", description: TEXT }],
      }),
    );
    writeFileSync(
      join(home, ".devd", "config.json"),
      JSON.stringify({
        claude_model: "claude-opus-5-5",
        machines: { hq: pinnedHq(4) },
        hq_verifier_slots: 2,
        connections: {
          c: {
            kind: "file",
            file: trackerFile,
            states: {
              ready: "Todo",
              in_progress: "In Progress",
              in_review: "In Review",
              done: "Done",
            },
          },
        },
        projects: { p: { repo, connection: "c", teams: ["A"] } },
      }),
    );

    const clock = new FakeClock(realClock.now() - 3 * HOUR);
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
    const card = CardId.parse("A-1");
    store.recordMerge({ card_id: card, repo, merge_time: clock.now() - 1, card_class: "1-3" });
    store.appendEvent("card.landed", { card: "A-1", connection: "c", seq: 1, commit, repos: [] });
    store.recordLanding(card, commit);
    // The Engineer of the card ended before the landing.
    const eng = crypto.randomUUID();
    store.insertSession({
      session_id: eng,
      name: "eng:A-1",
      role: "engineer",
      card_id: "A-1",
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: eng,
      cwd: home,
      status: "running",
      started_at: clock.now() - 1_000,
    });
    store.recordSessionExit(eng, null);
    const verifier = crypto.randomUUID();
    store.insertSession({
      session_id: verifier,
      name: "ver:A-1",
      role: "engineer",
      card_id: "A-1",
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: verifier,
      cwd: home,
      status: "running",
      started_at: clock.now(),
      verifier: true,
    });
    store.appendEvent("verify.started", { card: "A-1", commit, round: 1, session: verifier });
    // The tick stopped the verifier for its wait: a stop, not an end by itself.
    store.recordSessionExit(verifier, "stop", "tick", { actor: "tick", reason: "wait" });
    store.appendEvent("tick.wait-stop", {
      session: verifier,
      card: "A-1",
      project: "p",
      until: realClock.now() + 2 * HOUR,
      reason: "access",
      rule: "waiting",
    });
    store.close();

    const env = childEnv(home, {
      ...GIT_ENV,
      PATH: `${bin}:${childEnv(home).PATH}`,
    });
    // The commands run through `main` in this process. The tick gets a fixed load, so the load of
    // the host that runs the gate does not decide the placement of the verifier.
    const deps: CliDeps = {
      ...realCliDeps(fetch, runtimeWiring(process.platform), realClock),
      env,
      cwd: home,
      out: () => {},
      err: (text) => {
        stderr += text;
      },
      tick: {
        seams: {
          hostLoad: () => ({ load1: 0, cores: 8 }),
          hostDisk: () => ({ percent: 10, availableBytes: 500 * 2 ** 30 }),
        },
      },
    };
    let stderr = "";
    // The runner and the slot probes start tmux and systemd from the environment of this process.
    const saved = { ...process.env };
    Object.assign(process.env, env);
    restoreEnv = () => {
      for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
      Object.assign(process.env, saved);
    };
    const reopened = await main(
      ["pmv", "reopen", "--card", "A-1", "--reason", "access is set up"],
      deps,
    );
    expect([reopened, stderr]).toEqual([0, ""]);
    const ticked = await main(["tick"], deps);
    const read = Store.open(join(home, ".devd", "devd.db"), clock);
    if (!read.ok) throw new Error(read.error.kind);
    const closed = read.value.eventsOfKind("tick.stop-closed");
    const started = read.value.eventsOfKind("verify.started");
    const errors = read.value.eventsOfKind("tick.error").map((e) => JSON.stringify(e.data));
    read.value.close();
    expect([ticked, errors]).toEqual([0, []]);
    expect(closed).toHaveLength(1);
    expect(closed[0]?.data.reason).toBe("reopened");
    expect(started).toHaveLength(2);
    expect(started[1]?.data.commit).toBe(commit);
    expect(readFileSync(log, "utf8")).toContain("claude-started card=A-1 verifier=1");
  } finally {
    restoreEnv();
    await server.stop(true);
  }
});
