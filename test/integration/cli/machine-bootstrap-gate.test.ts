import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gateScript } from "../../../src/cli/machine.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { run } from "../../../src/core/run.ts";
import { childEnv } from "../../helpers/env.ts";
import { realClock } from "../../helpers/race.ts";
import { tempDir } from "../../helpers/tmp.ts";

// Twelve runs, at most 5 s each: 60 s plus 5 s of setup is the 65 s file budget.
const RUN_MS = 5_000;

const WRAPPER = 'PATH="$HOME/.local/bin:$PATH"; exec "$@"';

/** The command line the ssh transport sends for argv, as `sshd` hands it to the gate. */
function sent(argv: string[]): string {
  const words = argv.map((w) => `'${w.replaceAll("'", "'\\''")}'`).join(" ");
  return `printf 'devd-remote-started\\n' >&2; ${words}`;
}

/** Runs the gate script as `command=` does, with a stand-in `devd` that prints its words. */
async function throughGate(command: string): Promise<{ code: number | null; out: string }> {
  const home = tempDir();
  mkdirSync(join(home, ".local", "bin"), { recursive: true });
  const fake = join(home, ".local", "bin", "devd");
  writeFileSync(fake, '#!/bin/sh\nfor a in "$@"; do echo "[$a]"; done\necho "mode=$DEVD_MODE"\n');
  chmodSync(fake, 0o755);
  const gate = join(home, "gate.sh");
  writeFileSync(gate, gateScript(), { mode: 0o755 });
  const res = await run(
    {
      cmd: "sh",
      args: [gate],
      purpose: "test: run the gate script",
      timeoutMs: RUN_MS,
      env: childEnv(home, { SSH_ORIGINAL_COMMAND: command }),
    },
    { clock: realClock, logger: new MemoryLogger(realClock) },
  );
  if (!res.ok) throw new Error("the gate script did not start");
  return { code: res.value.exitCode, out: res.value.stdout };
}

describe("the command= gate of a bootstrapped worker's key", () => {
  test("runs devd with quoted words, env assignments and an embedded quote", async () => {
    const argv = [
      "sh",
      "-c",
      WRAPPER,
      "sh",
      "env",
      "DEVD_SESSION_ID=s1",
      "DEVD_MODE=hq",
      "devd",
      "status",
      "it's here",
    ];
    const res = await throughGate(sent(argv));
    expect(res.out).toContain("[status]");
    expect(res.out).toContain("[it's here]");
    expect(res.out).toContain("mode=hq");
    expect(res.code).toBe(0);
  });

  test("lets the reachability probe through, which doctor sends as true", async () => {
    expect((await throughGate(sent(["true"]))).code).toBe(0);
  });

  test("refuses a command that is not devd", async () => {
    const res = await throughGate(sent(["sh", "-c", WRAPPER, "sh", "env", "rm", "-rf", "x"]));
    expect(res.code).toBe(126);
    expect(res.out).not.toContain("[");
  });

  test("refuses a devd call with a shell word glued on", async () => {
    const argv = ["sh", "-c", WRAPPER, "sh", "env", "devd", "status"];
    expect((await throughGate(`${sent(argv)}; echo pwned`)).code).toBe(126);
  });

  const envCall = (assignments: string[], devd: string[]) =>
    sent(["sh", "-c", WRAPPER, "sh", "env", ...assignments, "devd", ...devd]);

  test("runs the exact ping of doctor with no session and no key", async () => {
    const res = await throughGate(envCall(["DEVD_HQ_PROTOCOL=1"], ["hq-store", "ping", "{}"]));
    expect(res.out).toContain("[ping]");
    expect(res.code).toBe(0);
  });

  test("refuses an env call with no session and no key", async () => {
    const res = await throughGate(envCall(["DEVD_HQ_PROTOCOL=1"], ["sessions"]));
    expect(res.code).toBe(126);
    expect(res.out).not.toContain("[");
  });

  test("lets an env call with a session id reach devd", async () => {
    const res = await throughGate(envCall(["DEVD_SESSION_ID=x"], ["sessions"]));
    expect(res.out).toContain("[sessions]");
    expect(res.code).toBe(0);
  });

  test("lets an env call with an HQ key reach devd", async () => {
    const res = await throughGate(envCall(["DEVD_HQ_KEY=x"], ["hq-store", "getCard", "{}"]));
    expect(res.out).toContain("[getCard]");
    expect(res.code).toBe(0);
  });

  test("does not count an empty id or a name after devd as a session", async () => {
    expect((await throughGate(envCall(["DEVD_SESSION_ID="], ["sessions"]))).code).toBe(126);
    expect((await throughGate(envCall([], ["sessions", "DEVD_SESSION_ID=x"]))).code).toBe(126);
    expect(
      (await throughGate(envCall(["DEVD_HQ_PROTOCOL=1"], ["hq-store", "ping", "{}", "x"]))).code,
    ).toBe(126);
  });

  test("refuses a ping that is not the exact one when it names no session", async () => {
    const res = await throughGate(envCall([], ["hq-store", "getCard", "{}"]));
    expect(res.code).toBe(126);
  });
});
