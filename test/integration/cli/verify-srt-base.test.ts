import { expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { ok } from "../../../src/core/result.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeCodeHost } from "../../helpers/fake-code-host.ts";
import { FakeReviewer } from "../../helpers/fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { ShipRepo, storeReview, withStore } from "../../helpers/ship-repo.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { lastingTempDir, withoutLiveOutputLine } from "../../helpers/tmp.ts";

setDefaultTimeout(50_000);

const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done" },
];
const config = {
  connections: {
    one: {
      kind: "linear",
      workspace: "personal",
      team: "A",
      api_key_env: "DEVD_TEST_KEY_ONE",
      states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
    },
  },
  projects: { p1: { repo: "/r/example-handle2/one", connection: "one" } },
};
const TEST_FILE = "test/a.test.ts";
// The one test file fails everywhere: the output names it the way the test gate does.
const FAILING = `echo '${TEST_FILE}:'; echo '(fail) a > boom'; exit 1`;

const Settings = z.object({ filesystem: z.object({ allowWrite: z.array(z.string()) }) });

/** A fake `srt` that logs its settings, folder and checked-out commit, then runs the command. */
function fakeSrt(bin: string, log: string): void {
  mkdirSync(bin, { recursive: true });
  const file = join(bin, "srt");
  writeFileSync(
    file,
    `#!/bin/sh\nS="$(cat "$2")"\nshift 3\nprintf '%s\\t%s\\t%s\\t%s\\n' "$S" "$PWD" "$(git rev-parse HEAD 2>/dev/null)" "$*" >> ${log}\nexec "$@"\n`,
  );
  chmodSync(file, 0o755);
}

type Call = { allowWrite: string[]; cwd: string; head: string; cmd: string };

async function rig() {
  const repo = await ShipRepo.create(
    { [TEST_FILE]: "// fails\n", "src/a.txt": "0\n" },
    lastingTempDir("devd-verify-srt-", () => {}),
  );
  repo.config({
    lint: ["true"],
    test: ["sh", "-c", FAILING, "t"],
    command_timeout_ms: 20_000,
  });
  repo.write(".devd/check.json", JSON.stringify({ no_behaviour: "a test of the sandbox" }));
  await repo.commit({ "src/a.txt": "1\n" }, "Change the file\n\nA change.");
  mkdirSync(join(repo.home, ".devd"), { recursive: true });
  writeFileSync(join(repo.home, ".devd", "config.json"), JSON.stringify(config));
  const bin = join(repo.home, "bin");
  const log = join(repo.home, "srt.log");
  fakeSrt(bin, log);
  const tracker = new FakeTracker(STATES);
  tracker.put("A-1", "In Progress", "Change", "A change.");
  const { factory } = fakeFactory({ one: tracker });
  const clock = new SupervisedClock(10_000);
  const host = new FakeCodeHost(repo.remote, clock);
  const reviewer = new FakeReviewer(() => ok({ message: "{}", usage: null }));
  async function cli(argv: readonly string[]) {
    let errText = "";
    const deps: CliDeps = {
      clock,
      env: {
        ...repo.env(),
        PATH: `${bin}:${repo.env().PATH ?? ""}`,
        DEVD_TEST_KEY_ONE: "sentinel-value-one",
      },
      cwd: repo.dir,
      out: () => {},
      err: (t) => {
        errText += withoutLiveOutputLine(t);
      },
      platform: "darwin",
      verifyResults: storedVerifyResults,
      codeHost: host.factory(),
      which: () => null,
      tracker: factory,
      reviewer: reviewer.factory(),
      runner: () => {
        throw new Error("this test never starts a session");
      },
      git: (d) => gitRunner(d),
      readStdin: async () => "",
    };
    const code = await main(argv, deps);
    return { code, err: errText.trim() };
  }
  const calls = (): Call[] => {
    let text = "";
    try {
      text = readFileSync(log, "utf8");
    } catch {}
    return text
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [settings = "", cwd = "", head = "", cmd = ""] = line.split("\t");
        return {
          allowWrite: Settings.parse(JSON.parse(settings)).filesystem.allowWrite,
          cwd,
          head,
          cmd,
        };
      });
  };
  const review = async () => {
    const key = await repo.key();
    withStore(join(repo.home, ".devd", "devd.db"), (s) => storeReview(s, "A-1", key, "PASS"));
  };
  return { repo, cli, calls, review };
}

test("a failing test on the head and on the base runs through srt, and base git does not", async () => {
  const t = await rig();
  const s1 = await t.cli(["verify", "--card", "A-1", "--check", ".devd/check.json"]);
  expect(s1.err).toBe("");
  expect(s1.code).toBe(0);
  await t.review();
  const head = await t.repo.git(["rev-parse", "HEAD"]);
  const baseTip = await t.repo.remoteRef("refs/heads/main");
  const full = await t.cli(["verify", "--full", "--card", "A-1"]);
  console.log(`full verify: exit ${full.code}: ${full.err}`);
  const all = t.calls();
  const testCalls = all.filter((c) => c.head !== "" || c.cwd !== "");
  const onHead = testCalls.filter((c) => c.cwd === t.repo.dir);
  const onBase = testCalls.filter((c) => c.cwd !== t.repo.dir && c.head === baseTip);
  expect(onHead.length).toBeGreaterThanOrEqual(1);
  // `confirmed` runs a failing test twice on the base.
  expect(onBase).toHaveLength(2);
  for (const c of onBase) expect(c.allowWrite).toContain(c.cwd);
  for (const c of onHead) expect(c.allowWrite).toContain(t.repo.dir);
  // Only the test commands go through srt: the log holds no git command of the base check.
  expect(all.every((c) => c.head === head || c.head === baseTip)).toBe(true);
  // Every logged command is the lint or the test command; none is a git command of the base check.
  expect(all.every((c) => c.cmd === "true" || c.cmd.startsWith("sh -c echo '"))).toBe(true);
  expect(all.some((c) => /(^|\s)git(\s|$)/.test(c.cmd))).toBe(false);
});

test("a base override that is not the default branch tip is checked out", async () => {
  const t = await rig();
  const older = await t.repo.git(["rev-parse", "HEAD~1"]);
  await t.repo.moveMain();
  expect(
    (await t.cli(["verify", "--card", "A-1", "--check", ".devd/check.json", "--base", older])).code,
  ).toBe(0);
  await t.review();
  await t.cli(["verify", "--full", "--card", "A-1", "--base", older]);
  const onBase = t.calls().filter((c) => c.cwd !== t.repo.dir);
  expect(onBase.length).toBeGreaterThanOrEqual(1);
  for (const c of onBase) expect(c.head).toBe(older);
});
