import { beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { relayCommand } from "../../../src/cli/relay.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { CHILD_START_HEADROOM_MS } from "../../helpers/budget.ts";
import { buildHostBinary, exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { depsFor, SESSION_ENV, SID } from "../../helpers/hq-world.ts";
import { realClock } from "../../helpers/race.ts";
import { tempDir } from "../../helpers/tmp.ts";

// Each test starts a few real devd processes, each bounded by CHILD_MS.
const CHILD_MS = CHILD_START_HEADROOM_MS * 3;
setDefaultTimeout(CHILD_MS * 3);
beforeAll(async () => {
  await buildHostBinary();
}, 5_000);

/** A standalone devd home with a running Engineer session, its worktree, private git folder and wrapper folder. */
function world() {
  const home = tempDir();
  const devd = join(home, ".devd");
  const locks = join(devd, "locks");
  const worktree = join(home, "work");
  const staging = join(home, "staging");
  const wrapper = join(home, "wrapper");
  const bin = join(home, "bin");
  for (const dir of [devd, locks, worktree, staging, wrapper, bin]) mkdirSync(dir);
  const gitDir = join(home, "gitdir");
  mkdirSync(gitDir);
  writeFileSync(join(worktree, ".git"), `gitdir: ${gitDir}\n`);
  writeFileSync(join(devd, "config.json"), "{}");
  writeFileSync(
    join(locks, `codex-staging-${SID}.json`),
    JSON.stringify({ worktree, directory: staging, branch: "devd/MOX-1", head: "a".repeat(40) }),
  );
  const opened = Store.open(join(devd, "devd.db"), realClock);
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
      started_at: realClock.now(),
      secret_hash: hashSessionSecret(SESSION_ENV.DEVD_SESSION_SECRET),
      launch_runner: "claude",
    });
  } finally {
    opened.value.close();
  }
  return { home, worktree, wrapper, bin, out: tempDir() };
}

const sessionEnv = (home: string, bin: string) =>
  childEnv(home, {
    ...SESSION_ENV,
    DEVD_CODEX_ENGINEER: "1",
    PATH: `${bin}:${childEnv(home).PATH}`,
  });

const read = (path: string) => readFileSync(path, "utf8");

describe("devd relay with the real devd", () => {
  test("a stand-in program reaches the store through the relay and gets what the trusted child gets", async () => {
    const w = world();
    const real = await buildHostBinary();
    symlinkSync(real, join(w.bin, "devd"));
    const token = `token-${crypto.randomUUID()}`;
    const script = [
      `devd tell em "${token}" > "${w.out}/tell.out" 2> "${w.out}/tell.err"; echo $? > "${w.out}/tell.code"`,
      `devd tell > "${w.out}/usage.out" 2> "${w.out}/usage.err"; echo $? > "${w.out}/usage.code"`,
      `printf '%s' "$PATH" > "${w.out}/path"`,
    ].join("\n");
    const env = sessionEnv(w.home, w.bin);
    const relayed = await exec({
      cmd: real,
      args: ["relay", "--path-prefix", w.wrapper, "--", "sh", "-c", script],
      purpose: "test: devd relay around a stand-in program",
      cwd: w.worktree,
      env,
      timeoutMs: CHILD_MS,
    });
    expect(relayed).toMatchObject({ exitCode: 0, timedOut: false });
    expect(read(join(w.out, "tell.err"))).toBe("");
    // The message is in the store, from this session.
    const store = Store.open(join(w.home, ".devd", "devd.db"), realClock);
    if (!store.ok) throw new Error(store.error.kind);
    try {
      const stored = store.value.getMessage(store.value.maxMessageId());
      expect(stored?.text).toBe(token);
      expect(stored?.from_addr).toBe(SID);
    } finally {
      store.value.close();
    }
    // A failing command gives the exit code and the output of the trusted child.
    const direct = await exec({
      cmd: real,
      args: ["tell"],
      purpose: "test: the same failing command, run directly",
      cwd: w.worktree,
      env,
      timeoutMs: CHILD_MS,
    });
    expect(direct.exitCode).not.toBe(0);
    expect(Number(read(join(w.out, "usage.code")))).toBe(direct.exitCode ?? -1);
    expect(read(join(w.out, "usage.out"))).toBe(direct.stdout);
    expect(read(join(w.out, "usage.err"))).toBe(direct.stderr);
    expect(Number(read(join(w.out, "tell.code")))).toBe(0);
    // The program has the wrapper folder first on its PATH.
    expect(read(join(w.out, "path")).split(":")[0]).toBe(w.wrapper);
  });
});

describe("devd relay with a stand-in child", () => {
  test("the child has no wrapper folder, no relay or Codex marker, and the session identity", async () => {
    const w = world();
    const real = await buildHostBinary();
    const child = join(w.home, "child.sh");
    writeFileSync(
      child,
      `#!/bin/sh
env > "${w.out}/child.env"
echo "child out $*"
echo "child err $*" >&2
exit 3
`,
    );
    chmodSync(child, 0o755);
    const program = join(w.home, "program.sh");
    writeFileSync(
      program,
      `#!/bin/sh
"${real}" tell em hello > "${w.out}/p.out" 2> "${w.out}/p.err"
echo $? > "${w.out}/p.code"
printf '%s' "$PATH" > "${w.out}/p.path"
`,
    );
    chmodSync(program, 0o755);
    const env = sessionEnv(w.home, w.bin);
    const deps = {
      ...depsFor(
        { home: w.home, cwd: w.worktree, clock: new FakeClock(0), env },
        () => {},
        () => {},
      ),
      clock: realClock,
    };
    const code = await relayCommand(["--path-prefix", w.wrapper, "--", program], deps, {
      command: [child],
    });
    expect(code).toBe(0);
    // The client printed what the child printed, and exited as the child did.
    expect(read(join(w.out, "p.out"))).toBe("child out tell em hello\n");
    expect(read(join(w.out, "p.err"))).toBe("child err tell em hello\n");
    expect(read(join(w.out, "p.code"))).toBe("3\n");
    expect(read(join(w.out, "p.path")).split(":")[0]).toBe(w.wrapper);
    const childEnvText = read(join(w.out, "child.env"));
    const names = childEnvText.split("\n").map((line) => line.split("=")[0]);
    expect(names).toContain("DEVD_SESSION_ID");
    for (const marker of ["DEVD_RELAY_DIRECTORY", "DEVD_CODEX_ENGINEER", "DEVD_CODEX_VERIFIER"])
      expect(names).not.toContain(marker);
    expect(childEnvText).not.toContain(w.wrapper);
  });
});

describe("devd relay with a long output", () => {
  test("output above 16 MiB and the exit code come back whole", async () => {
    const w = world();
    const real = await buildHostBinary();
    const child = join(w.home, "child.sh");
    writeFileSync(child, "#!/bin/sh\nhead -c 20000000 /dev/zero | tr '\\0' x\nexit 4\n");
    chmodSync(child, 0o755);
    const program = join(w.home, "program.sh");
    writeFileSync(
      program,
      `#!/bin/sh
"${real}" tell em hello | wc -c > "${w.out}/size"
"${real}" tell em hello > /dev/null
echo $? > "${w.out}/code"
`,
    );
    chmodSync(program, 0o755);
    const deps = {
      ...depsFor(
        { home: w.home, cwd: w.worktree, clock: new FakeClock(0), env: sessionEnv(w.home, w.bin) },
        () => {},
        () => {},
      ),
      clock: realClock,
    };
    expect(await relayCommand(["--", program], deps, { command: [child] })).toBe(0);
    expect(read(join(w.out, "size")).trim()).toBe("20000000");
    expect(read(join(w.out, "code")).trim()).toBe("4");
  });
});
