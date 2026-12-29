/**
 * Every spawn and resume hands the runner the exact composed prompt of the session's role.
 * The expected text is built here from the role files, in the order the roles are documented.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Clock } from "../../../src/core/clock.ts";
import { run } from "../../../src/core/run.ts";
import { engineerRepo, ID1 } from "../../helpers/engineer-repo.ts";
import { childEnv, realDeps, recordChild } from "../../helpers/env.ts";
import { boxOf, WRAPPED_SECOND_TYPED, WRAPPED_SUGGESTION } from "../../helpers/pane-fixtures.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { killGroupQuietly } from "../../helpers/proc.ts";
import { pollUntilAsync, realClock } from "../../helpers/race.ts";
import { tempDir } from "../../helpers/tmp.ts";

const role = (name: string) => readFileSync(join(REPO_ROOT, "roles", `${name}.md`), "utf8");
type Name = "tl" | "engineer" | "em";
const NAMES: Name[] = ["tl", "engineer", "em"];
const HEADING = "## Lines from devd tick";

const KAI =
  "Your name is Kai. Use they/them for yourself. Write like a calm, direct colleague in a chat app. Use plain words and short sentences. Add no tags, and no card ids unless the owner asks for one.";

const EXPECTED: Record<Name, string> = {
  tl: [
    role("tl"),
    role("tl-scan"),
    role("release"),
    role("autonomy"),
    role("environment-recovery"),
  ].join("\n"),
  engineer: [role("engineer"), role("autonomy")].join("\n"),
  em: `${role("em")}\n## Who you are\n\n${KAI}\n\n${role("autonomy")}\n${role("environment-recovery")}`,
};

const SPAWN: Record<Name, string[]> = {
  tl: ["spawn", "tl", "--project", "p1", "--prompt", "plan"],
  engineer: ["spawn", "engineer", "--card", "A-1", "--project", "p1"],
  em: ["spawn", "em"],
};

describe("the prompt file handed to the runner", () => {
  test.each(NAMES)(
    "%s: spawn, resume after stop and resume after a crash hand over the composed prompt",
    async (name) => {
      const t = await engineerRepo();
      expect((await t.cli([...SPAWN[name]])).code).toBe(0);
      await t.runner.drain();
      const address = name === "tl" ? "tl:p1" : name === "engineer" ? "eng:A-1" : "em";
      const fileOf = (spec: { rolePromptFile: string } | undefined) =>
        readFileSync(spec?.rolePromptFile ?? "/nowhere", "utf8");

      expect(fileOf(t.runner.specs[0])).toBe(EXPECTED[name]);
      if (name === "tl") {
        const path = t.runner.specs[0]?.rolePromptFile ?? "/nowhere";
        const reference = readFileSync(join(dirname(path), "tl-reference.md"), "utf8");
        expect(reference).toBe(role("tl-reference"));
        expect(reference).toContain("if a choice remains, pick by your judgment");
        expect(reference).toContain("Why: ambiguous proof is no compatibility");
        expect(fileOf(t.runner.specs[0])).toContain(
          "apply the routine approved-work decisions in roles/tl-reference.md",
        );
      }

      // The file handed over is deleted before each resume, so only a fresh write can pass.
      const drop = () => rmSync(t.runner.specs[0]?.rolePromptFile ?? "/nowhere", { force: true });
      drop();

      // The `devd resume` branch.
      expect((await t.cli(["stop", address])).code).toBe(0);
      expect((await t.cli(["resume", address, "--message", "go"])).code).toBe(0);
      expect(fileOf(t.runner.resumes[0]?.spec)).toBe(EXPECTED[name]);

      // The branch that resumes without being asked.
      drop();
      t.runner.kill(ID1);
      await t.cli(["poll"]);
      expect(t.runner.resumes).toHaveLength(2);
      expect(fileOf(t.runner.resumes[1]?.spec)).toBe(EXPECTED[name]);

      expect(EXPECTED[name].includes(HEADING)).toBe(name === "tl");
    },
  );
});

describe("the EM persona file", () => {
  test("is read at spawn and again at resume", async () => {
    const t = await engineerRepo();
    const file = join(t.repo.home, ".devd", "em-persona.md");
    mkdirSync(join(t.repo.home, ".devd"), { recursive: true });
    writeFileSync(file, "Your name is Sam.");
    expect((await t.cli(["spawn", "em"])).code).toBe(0);
    await t.runner.drain();
    const fileOf = (spec: { rolePromptFile: string } | undefined) =>
      readFileSync(spec?.rolePromptFile ?? "/nowhere", "utf8");
    expect(fileOf(t.runner.specs[0])).toContain("## Who you are\n\nYour name is Sam.\n\n");

    writeFileSync(file, "Your name is Ash.");
    expect((await t.cli(["stop", "em"])).code).toBe(0);
    expect((await t.cli(["resume", "em", "--message", "go"])).code).toBe(0);
    const resumed = fileOf(t.runner.resumes[0]?.spec);
    expect(resumed).toContain("## Who you are\n\nYour name is Ash.\n\n");
    expect(resumed).not.toContain("Sam");
  });
});

/** The background process ends on its release file; this limit (32 s) is above the test limit, and the process ends at once on release. Then a handshake and the longest wait for a wake. */
const LONG_WAIT_MS = 32_000;
/** The longest the cleanup waits for both waits to end after the release and the stop. */
const CLEANUP_MS = 3_000;
const HANDSHAKE_MS = 5_000;
const WAKE_MS = 5_000;
/** Two handshakes and one wake (5 s each), the cleanup (two 3 s bounds) and the setup: below `budget_s` of the manifest. */
const TEST_MS = 28_000;

describe("the inbox wait beside a long background wait", () => {
  test("the Engineer prompt reads the inbox at checkpoints and does not order the inbox wait", () => {
    const text = role("engineer");
    expect(text).toContain("long gate or script wait");
    expect(text).toMatch(
      /run `devd inbox` at each checkpoint and read the inbox when that wait ends/,
    );
    expect(text).toContain("never run `devd inbox --wait`");
    // The wait is named twice: in a reason and in the prohibition.
    expect(text.match(/inbox\s+--wait/g)).toHaveLength(2);
  });
  test(
    "replay: an idle prompt receives an actionable message while a background wait continues",
    async () => {
      const t = await engineerRepo();
      await t.spawn("A-1");
      // The Engineer runs a long background wait: a real process that ends only on the release file.
      const dir = tempDir("devd-role-prompts-");
      const started = join(dir, "started");
      const release = join(dir, "release");
      let ended = false;
      let childPid = 0;
      const longWait = run(
        {
          cmd: "bash",
          args: ["-c", `echo up > "${started}"; while [ ! -f "${release}" ]; do sleep 0.05; done`],
          purpose: "test: a long background wait",
          timeoutMs: LONG_WAIT_MS,
          env: childEnv(t.repo.home, {}),
        },
        {
          ...realDeps({}),
          onSpawn: (p) => {
            childPid = p;
            recordChild(p);
          },
        },
      ).then(() => {
        ended = true;
      });
      const as = { DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: ID1 };
      let inboxWait: Promise<unknown> = Promise.resolve();
      let inboxEnded = true;
      // The inbox wait polls through this clock: `stop` ends its sleep at once with an error, and
      // every later sleep fails, so the wait ends without waiting for the next poll.
      let stopped = false;
      let stop: () => void = () => {};
      const stopSignal = new Promise<void>((resolve) => {
        stop = resolve;
      });
      const stoppable: Clock = {
        ...realClock,
        sleep: async (ms) => {
          if (stopped) throw new Error("stopped by the test");
          await Promise.race([realClock.sleep(ms), stopSignal]);
          if (stopped) throw new Error("stopped by the test");
        },
      };
      try {
        expect(await pollUntilAsync(async () => existsSync(started), HANDSHAKE_MS)).toBe(true);
        // The inbox wait runs beside it, on the real clock, as the same session.
        inboxEnded = false;
        inboxWait = t.cli(["inbox", "--wait"], t.worktree("A-1"), as, "", stoppable).finally(() => {
          inboxEnded = true;
        });
        const lockFile = join(t.repo.home, ".devd", "waits", `${encodeURIComponent(ID1)}.lock`);
        const held = async () => existsSync(lockFile) && readFileSync(lockFile, "utf8") !== "";
        expect(await pollUntilAsync(held, HANDSHAKE_MS)).toBe(true);
        t.runner.paneReading = { quiet_s: 0, tool_running: true };
        t.runner.panes.set(ID1, WRAPPED_SUGGESTION);
        // Echo typed input and clear it on Enter, as the real terminal does.
        const sendKeys = t.runner.sendKeys.bind(t.runner);
        t.runner.sendKeys = async (ref, keys) => {
          const result = await sendKeys(ref, keys);
          if (result.ok)
            t.runner.panes.set(
              ref.sessionId,
              keys === "Enter" ? WRAPPED_SUGGESTION : boxOf(keys.text),
            );
          return result;
        };
        const told = await t.cli(
          ["tell", "eng:A-1", "new order", "--pane"],
          undefined,
          {},
          "",
          realClock,
        );
        // Delivery succeeds without stopping the background job or acknowledging its message.
        expect(told).toMatchObject({ code: 0, out: "typed\n", err: "" });
        expect(t.runner.keysCalls).toContain("Enter");
        expect(ended).toBe(false);
        expect(t.db((s) => s.pendingMessages(["eng:A-1"]).map((m) => m.text))).toEqual([
          "new order",
        ]);
        // A draft in the prompt is still refused, and the message is not lost.
        t.runner.paneReading = { quiet_s: 0, tool_running: false };
        t.runner.panes.set(ID1, WRAPPED_SECOND_TYPED);
        const drafted = await t.cli(
          ["tell", "eng:A-1", "second order", "--pane"],
          undefined,
          {},
          "",
          realClock,
        );
        expect(drafted.out + drafted.err).toContain("prompt holds a draft");
        // The inbox wait wakes on the new message while the long wait still runs (the next wake).
        const woke = await Promise.race([inboxWait, realClock.sleep(WAKE_MS).then(() => null)]);
        expect(woke).toMatchObject({ code: 0, out: expect.stringContaining("new order") });
        expect(ended).toBe(false);
        const inbox = await t.cli(["inbox"], t.worktree("A-1"), as);
        expect(inbox.err).toBe("");
        expect(inbox.out).toContain("new order");
        expect(inbox.out).toContain("second order");
        expect(role("engineer")).toContain("read the inbox when that wait ends");
        expect(role("tl").length).toBeLessThanOrEqual(9300);
      } finally {
        // A failed assertion must not leave either wait running: release the process, stop the
        // inbox wait at its next poll (a second at most) and await both.
        writeFileSync(release, "go");
        stopped = true;
        stop();
        const bothEnded = Promise.allSettled([longWait, inboxWait]);
        const bounded = () => Promise.race([bothEnded, realClock.sleep(CLEANUP_MS)]);
        await bounded();
        // Kill the process group only while this test still knows its process runs: a group id
        // can be reused once the process has ended. The stopped clock already ends the inbox wait.
        if (!ended && childPid > 0) killGroupQuietly(childPid);
        await bounded();
        expect({ process: ended, inboxWait: inboxEnded }).toEqual({
          process: true,
          inboxWait: true,
        });
      }
    },
    TEST_MS,
  );
});
