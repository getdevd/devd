/** The real tick on a temp devd home: a landed card with a gone Engineer is not looked up. */
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeSessionRunner } from "../../helpers/fake-runner.ts";
import { ran } from "../../helpers/fake-transport.ts";
import { routedTransport } from "../../helpers/fake-worker.ts";
import { addLiveTl } from "../../helpers/live-tl.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { roomyWorker } from "../../helpers/roomy-worker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
const CONFIG = {
  claude_model: "claude-opus-5-5",
  projects: { p: { repo: "/r/o/p" } },
  watchdog: { minutes: 0, idle_minutes: 0 },
  machines: {
    hq: { slots: 4 },
    vm: { slots: 2, ssh: { host: "vm.net", user: "dev", key: "/keys/k" } },
  },
};

/** Five tick passes; the Engineer of A-1 ran on `vm` and is gone, the scan row is on `vm`. */
async function passes(landed: boolean) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(CONFIG));
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const resumes: string[] = [];
  const real = new FakeSessionRunner(async () => ({ code: 0, out: "", err: "" }));
  const transport = routedTransport((c) => {
    if (c.argv.includes("resume")) resumes.push(c.argv.join(" "));
    return ran(0, "{}");
  });
  const id = "00000000-0000-4000-8000-000000000001";
  // The gone Engineer is on hq; the scan row is on vm, where no Engineer session exists.
  insertOpen(store, {
    session_id: id,
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p",
    machine: "hq",
    runtime: "fake",
    handle: id,
    cwd: join(home, "missing-worktree"),
    status: "running",
    started_at: 1_000,
  });
  store.recordSessionExit(id, null);
  if (landed) store.recordLanding(CardId.parse("A-1"), "a".repeat(40));
  addLiveTl(store, ["p"], clock.now());
  store.close();
  const scan = async () => ({
    exitCode: 0,
    stdout: JSON.stringify({
      rows: [
        { card_id: "A-1", machine: "vm", attention: "gone", exit_reason: null, project: "p" },
        {
          card_id: "A-1",
          machine: "vm",
          state: "running",
          attention: "quiet",
          idle_s: 400,
          tool_running: false,
          project: "p",
        },
      ],
    }),
    stderr: "",
  });
  for (let i = 0; i < 5; i++) {
    const deps: CliDeps = {
      clock,
      env: { HOME: home },
      cwd: "/nonexistent",
      out: () => {},
      err: () => {},
      which: () => null,
      tracker: () => {
        throw new Error("tick builds no tracker");
      },
      reviewer: () => {
        throw new Error("tick builds no reviewer");
      },
      verifyResults: storedVerifyResults,
      runner: () => real,
      git: gitRunner,
      codeHost: () => {
        throw new Error("tick builds no code host");
      },
      readStdin: async () => "",
      transport,
      tick: { seams: { worker: roomyWorker, scan } },
    };
    await main(["tick"], deps);
  }
  const again = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!again.ok) throw new Error(again.error.kind);
  const errors = again.value
    .eventsOfKind("tick.error")
    .filter((e) => JSON.stringify(e.data).includes("no session for")).length;
  again.value.close();
  return { errors, resumes: resumes.length + real.resumes.length };
}

test("five passes: a landed card records no error and no resume; in progress records it", async () => {
  const landed = await passes(true);
  const open = await passes(false);
  console.log(
    `landed: errors=${landed.errors} resumes=${landed.resumes}; in progress: errors=${open.errors}`,
  );
  expect(landed).toEqual({ errors: 0, resumes: 0 });
  expect(open.errors).toBeGreaterThan(0);
});
