/**
 * The real `devd tick` with real `systemd-run --user`: the groom starts its review as a unit and
 * the tick returns while a stub model still runs. A second tick starts no second unit, and the
 * result of the unit is applied once. The stub `claude` appends a line to a counter file, waits for
 * a release file (polled every 200 ms, 60 s at most) and then answers PASS. The observations are written to ~/.devd/evidence/.
 */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { exec, REPO_ROOT } from "../../helpers/cli.ts";
import { realClock } from "../../helpers/race.ts";
import { tempDir } from "../../helpers/tmp.ts";

const clock = realClock;
/** The tick must return within this bound, while the stub still waits for its release file. */
const TICK_BOUND_MS = 20_000;
const STUB_WAIT_S = 60;
const CARD = [
  "## Goal",
  "",
  "Add a `shout` option to `greet` in `src/greet.ts`: with it, the greeting is in upper case.",
  "",
  "## Open decisions",
  "",
  "none",
  "",
  "## Acceptance criteria",
  "",
  'C1 | kind: unit | repo: repo | run: `bun test test/greet.test.ts` | assert: `greet("Ada", { shout: true })` returns `HELLO, ADA` and `greet("Ada")` still returns `Hello, Ada`.',
  "C2 | kind: pre-merge | actor: verifier | host: linux | repo: repo | run: `bun src/greet.ts` | output: ~/.devd/evidence/greet.txt | assert: the real command prints `HELLO, ADA` for the option and `Hello, Ada` without it.",
  "",
].join("\n");

async function sh(cmd: string, args: string[], cwd: string, env: Record<string, string>) {
  const out = await exec({
    cmd,
    args,
    cwd,
    env,
    purpose: `groom real run: ${cmd}`,
    // hygiene-allow real-deadline: the kill limit of one child; each child here ends in under a second.
    timeoutMs: 60_000,
  });
  return { code: out.exitCode, text: out.stdout + out.stderr };
}

/** One line for each unit directory of the scratch home: the start of its result file. */
function resultLines(home: string): string[] {
  const root = join(home, "groom");
  if (!existsSync(root)) return [];
  return readdirSync(root).map((name) => {
    const file = join(root, name, "result.json");
    return `unit ${name}: ${existsSync(file) ? readFileSync(file, "utf8").slice(0, 600) : "no result"}`;
  });
}

/** The end of the journal of one unit, for the evidence file. */
async function journalOf(name: string, cwd: string, env: Record<string, string>): Promise<string> {
  const log = await sh("journalctl", ["--user", "-u", name, "--no-pager", "-o", "cat"], cwd, env);
  return `journal of ${name}:\n${log.text.slice(-1500)}`;
}

/** Keeps the journal of each unit of the test in the evidence, then stops only those units. */
async function stopUnits(
  names: string[],
  cwd: string,
  env: Record<string, string>,
  say: (line: string) => void,
): Promise<void> {
  for (const name of names) {
    say(await journalOf(name, cwd, env));
    await sh("systemctl", ["--user", "stop", `${name}.service`], cwd, env);
  }
}

function saveEvidence(lines: string[]): void {
  const evidence = join(userInfo().homedir, ".devd", "evidence");
  mkdirSync(evidence, { recursive: true });
  writeFileSync(join(evidence, "groom-unit-real-run.txt"), `${lines.join("\n")}\n`);
}

/**
 * A slow host starts the stub late: poll the counter, not a fixed sleep. The stub waits for
 * its release file, so the unit is still active at the bound.
 */
async function waitForStub(calls: () => number, say: (line: string) => void): Promise<void> {
  const deadline = clock.now() + 15_000;
  let polls = 0;
  while (calls() < 1 && clock.now() < deadline) {
    polls += 1;
    await clock.sleep(250);
  }
  const line = `poll: ${polls} polls before the counter held ${calls()} line(s)`;
  say(line);
  console.log(line);
  if (calls() < 1) throw new Error("the stub was not called: the counter stayed at 0 after 15 s");
}

describe.skipIf(process.platform !== "linux")("the groom on real systemd units", () => {
  test("a tick returns while the model runs; the result is applied once", async () => {
    const root = tempDir("devd-groom-real-");
    const home = join(root, "home");
    const repo = join(root, "repo");
    const bin = join(root, "bin");
    const counter = join(root, "counter");
    const release = join(root, "release");
    mkdirSync(home);
    mkdirSync(bin);
    mkdirSync(join(repo, "src"), { recursive: true });
    mkdirSync(join(repo, ".devd"));
    writeFileSync(
      join(repo, "src/greet.ts"),
      'export const greet = (n: string) => "Hello, " + n;\n',
    );
    writeFileSync(
      join(repo, ".devd/config.json"),
      JSON.stringify({
        lint: ["true"],
        test: ["true"],
        test_report: "r.xml",
        default_branch: "main",
      }),
    );
    const env = Object.fromEntries(
      Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined),
    );
    const git = (...args: string[]) =>
      sh("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], repo, env);
    await git("init", "-q", "-b", "main");
    await git("add", "-A");
    await git("commit", "-q", "-m", "base");
    await sh("git", ["init", "-q", "--bare", "-b", "main", join(root, "origin.git")], root, env);
    await git("remote", "add", "origin", join(root, "origin.git"));
    await git("push", "-q", "origin", "main");
    // The review fetches origin's HEAD, so HEAD must name a branch that origin holds.
    const bare = join(root, "origin.git");
    const head = await sh("git", ["symbolic-ref", "HEAD"], bare, env);
    const originHead = head.text.trim();
    const held = await sh(
      "git",
      ["rev-parse", "--verify", "-q", `${originHead}^{commit}`],
      bare,
      env,
    );
    if (head.code !== 0 || held.code !== 0) {
      throw new Error(
        `fixture origin HEAD is "${originHead}", which is not a branch that origin holds`,
      );
    }
    await git("fetch", "-q", "origin");

    // The stub claude counts its calls, waits for the release file, then answers PASS; the devd shim runs this checkout.
    const reply = JSON.stringify({
      type: "result",
      result: "VERDICT: PASS\nThe card is clear.",
      structured_output: {
        verdict: "PASS",
        review_text: "VERDICT: PASS\nThe card is clear.",
        untagged_slow_criteria: [],
        real_run_criteria: [2],
        long_wait_criteria: [],
        beyond_title_criteria: [],
      },
      usage: { input_tokens: 3, output_tokens: 2 },
      total_cost_usd: 0.01,
    });
    const stub = [
      "#!/bin/sh",
      'if [ "$1" = "--version" ]; then echo "2.1.100 (Claude Code)"; exit 0; fi',
      `echo call >>'${counter}'`,
      `i=0; while [ ! -e '${release}' ] && [ $i -lt ${STUB_WAIT_S * 5} ]; do sleep 0.2; i=$((i+1)); done`,
      `printf '%s' '${reply}'`,
      "",
    ].join("\n");
    writeFileSync(join(bin, "claude"), stub);
    writeFileSync(
      join(bin, "devd"),
      `#!/bin/sh\nexec bun '${join(REPO_ROOT, "src/cli/main.ts")}' "$@"\n`,
    );
    chmodSync(join(bin, "claude"), 0o755);
    chmodSync(join(bin, "devd"), 0o755);

    const tracker = join(root, "tracker.json");
    writeFileSync(
      tracker,
      JSON.stringify({
        states: [
          { id: "s0", name: "Backlog", type: "backlog" },
          { id: "s1", name: "Todo", type: "unstarted" },
          { id: "s2", name: "In Progress", type: "started" },
          { id: "s3", name: "In Review", type: "started" },
          { id: "s4", name: "Done", type: "completed" },
        ],
        projects: [{ id: "pp", name: "p1" }],
        milestones: { pp: [{ id: "m1", name: "M1", sortOrder: 1 }] },
        cards: [
          {
            id: "A-1",
            title: "Add a shout option to greet",
            state: "Backlog",
            project: "p1",
            milestone: "M1",
            priority: 2,
            description: CARD,
          },
        ],
      }),
    );
    writeFileSync(
      join(home, "config.json"),
      JSON.stringify({
        claude_model: "claude-sonnet-5-5",
        connections: {
          c: {
            kind: "file",
            file: tracker,
            states: {
              ready: "Todo",
              in_progress: "In Progress",
              in_review: "In Review",
              done: "Done",
              backlog: "Backlog",
            },
          },
        },
        projects: { p1: { repo, connection: "c", teams: ["A"], owns: { teams: ["A"] } } },
        tick: { ready_floor: 1 },
        machines: { hq: { slots: 1, disk: { critical_free_gib: 1, warning_free_gib: 1 } } },
      }),
    );
    const run: Record<string, string> = {
      ...env,
      PATH: `${bin}:${env.PATH ?? ""}`,
      DEVD_HOME: home,
    };
    delete run.DEVD_SESSION_ID;
    delete run.DEVD_CARD;
    delete run.DEVD_ROLE;
    const lines: string[] = [];
    const say = (line: string) => lines.push(line);
    // Only the units of this test: its scratch home names them, other grooms on the host are left alone.
    const mine = (): string[] =>
      existsSync(join(home, "groom")) ? readdirSync(join(home, "groom")) : [];
    const units = async () =>
      (
        await sh(
          "systemctl",
          ["--user", "list-units", "devd-groom-*", "--state=active", "--plain", "--no-legend"],
          root,
          env,
        )
      ).text
        .split("\n")
        .filter((l) => mine().some((name) => l.startsWith(name)));
    const reviews = () => {
      const db = new Database(join(home, "devd.db"), { readonly: true });
      try {
        return z
          .object({ n: z.number() })
          .parse(
            db
              .query(
                "SELECT count(*) AS n FROM events WHERE kind = 'groom.step' AND data LIKE '%\"step\":\"review\"%'",
              )
              .get(),
          );
      } finally {
        db.close();
      }
    };
    const calls = () =>
      existsSync(counter)
        ? readFileSync(counter, "utf8")
            .split("\n")
            .filter((l) => l !== "").length
        : 0;
    const tick = async (label: string) => {
      const started = clock.now();
      const out = await sh("bun", [join(REPO_ROOT, "src/cli/main.ts"), "tick"], repo, run);
      say(`${label}: exit ${out.code} in ${clock.now() - started} ms`);
      return { ...out, ms: clock.now() - started };
    };
    try {
      const first = await tick("tick 1");
      expect(first.code).toBe(0);
      // The tick ends while the stub waits for its release file: no wait is in the tick.
      expect(first.ms).toBeLessThan(TICK_BOUND_MS);
      const during = await units();
      say(`units after tick 1: ${during.length} (${during.map((l) => l.split(" ")[0]).join(",")})`);
      expect(during).toHaveLength(1);
      await waitForStub(calls, say);
      for (const line of resultLines(home)) say(`before tick 2: ${line}`);
      await tick("tick 2");
      expect(await units()).toHaveLength(1);
      expect(calls()).toBe(1);
      say(`stub calls after tick 2: ${calls()}`);
      // The unit ends after the stub answers; the next tick applies the result once.
      writeFileSync(release, "go\n");
      const deadline = clock.now() + 40_000;
      while ((await units()).length > 0 && clock.now() < deadline) await clock.sleep(1000);
      expect(await units()).toHaveLength(0);
      for (const line of resultLines(home)) say(line);
      await tick("tick 3");
      say(`review steps after tick 3: ${reviews().n}`);
      const db = new Database(join(home, "devd.db"), { readonly: true });
      for (const r of db
        .query("SELECT kind, data FROM events WHERE kind LIKE 'groom.%' OR kind = 'tick.error'")
        .all())
        say(JSON.stringify(r).slice(0, 700));
      db.close();
      expect(reviews().n).toBe(1);
      await tick("tick 4");
      say(`review steps after tick 4: ${reviews().n}`);
      expect(reviews().n).toBe(1);
      expect(calls()).toBe(1);
    } finally {
      await stopUnits(mine(), root, env, say);
      saveEvidence(lines);
    }
  }, 150_000);
});
