import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { VERSION } from "../../../src/core/version.ts";
import { exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

const MAIN = join(import.meta.dir, "../../../src/cli/main.ts");
const clock = new FakeClock(1_000_000);
// A fresh id per run: the stub session is a real user unit, named by its id.
const GONE = crypto.randomUUID();

/** A home whose machine `hq` takes no new Engineers, with one gone Engineer that ran on it. */
function seeded(others: number) {
  const home = tempDir("resume-no-engineers-");
  const wt = join(home, "work", "p1", ".devd", "worktrees", "A-1");
  mkdirSync(wt, { recursive: true });
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "claude-sonnet-5-5",
      machines: { hq: { slots: 2, engineers: false } },
      projects: { p1: { repo: join(home, "work", "p1") } },
    }),
  );
  const bin = join(home, "stub-bin");
  mkdirSync(bin);
  // The agent command: a stub that sleeps, so the resumed session stays running.
  writeFileSync(
    join(bin, "claude"),
    // hygiene-allow real-deadline: the stub session sleeps; the unit stop in afterEach ends it.
    '#!/bin/sh\n[ "$1" = "--version" ] && echo 1.0.0 && exit 0\nexec sleep 30\n',
  );
  chmodSync(join(bin, "claude"), 0o755);
  // The session PATH must hold a devd of the running version.
  writeFileSync(join(bin, "devd"), `#!/bin/sh\necho ${VERSION}\n`);
  chmodSync(join(bin, "devd"), 0o755);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const add = (id: string, name: string, card: string, cwd: string) =>
    store.insertSession({
      session_id: id,
      name,
      role: "engineer",
      card_id: card,
      project: "p1",
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd,
      status: "running",
      started_at: clock.now(),
    });
  add(GONE, "eng:A-1", "A-1", wt);
  store.recordSessionExit(GONE, null);
  for (let n = 0; n < others; n++)
    add(
      `00000000-0000-4000-8000-0000000000c${n}`,
      `eng:B-${n}`,
      `B-${n}`,
      join(home, `other-${n}`),
    );
  store.close();
  return { home, path: `${bin}:${childEnv(home).PATH}` };
}

const devd = (home: string, path: string, ...args: string[]) =>
  exec({
    cmd: process.execPath,
    args: [MAIN, ...args],
    purpose: "test: devd against a seeded home",
    // hygiene-allow real-deadline: the run ends in seconds; the deadline only cuts a hung child.
    timeoutMs: 15_000,
    cwd: home,
    env: childEnv(home, { PATH: path }),
  });

afterEach(async () => {
  // The resume starts a real user unit for the stub; stop it.
  await exec({
    cmd: "systemctl",
    args: ["--user", "stop", `devd-session-${GONE}.service`],
    purpose: "test: stop the stub session unit",
    // hygiene-allow real-deadline: systemctl stop ends in under a second; the deadline cuts a hang.
    timeoutMs: 10_000,
    env: childEnv(tempDir("resume-no-engineers-stop-")),
  });
});

describe("a gone Engineer resumes on a machine that takes no new Engineers", () => {
  test("with a free slot the CLI resumes it on hq", async () => {
    const { home, path } = seeded(0);
    const run = await devd(home, path, "resume", GONE);
    expect(run.stderr + run.stdout).not.toContain("no machine has a free slot");
    expect([run.exitCode, run.stderr]).toEqual([0, ""]);
    const list = await devd(home, path, "sessions");
    expect(list.stdout).toMatch(/running/);
    expect(list.stdout).toContain("hq");
  }, 45_000);

  test("with both slots full it is refused", async () => {
    const { home, path } = seeded(2);
    const run = await devd(home, path, "resume", GONE);
    expect(run.exitCode).not.toBe(0);
    expect(run.stderr + run.stdout).toContain("no machine has a free slot");
  }, 45_000);
});
