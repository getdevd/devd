import { expect, test } from "bun:test";
import { chmodSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { realProbe } from "../../../src/cli/probe.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { run } from "../../../src/core/run.ts";
import { childEnv } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

// Loaded here, so a base without the check fails by assertion, not at load.
const sandboxMod = await import("../../../src/sessions/claude/sandbox.ts").catch(() => null);
const sandboxCheckScript = (): string => sandboxMod?.sandboxCheckScript() ?? "no sandbox check";

const LINES = {
  bwrap: "install sandbox bwrap: sudo apt-get install -y bubblewrap",
  socat: "install sandbox socat: sudo apt-get install -y socat",
  srt: "install sandbox srt: bun add -g @anthropic-ai/sandbox-runtime@0.0.83",
  ns: "install sandbox user namespaces: sudo sysctl -w kernel.unprivileged_userns_clone=1",
};

function stubs(names: Record<string, string>): string {
  const dir = tempDir();
  for (const [name, body] of Object.entries(names)) {
    const file = join(dir, name);
    writeFileSync(file, `#!/bin/sh\n${body}\n`);
    chmodSync(file, 0o755);
  }
  return dir;
}

const ALL = { bwrap: "exit 0", socat: "exit 0", srt: "exit 0" };

async function script(path: string) {
  expect(sandboxMod?.sandboxCheckScript).toBeDefined();
  const res = await run(
    {
      cmd: "/bin/sh",
      args: ["-c", sandboxCheckScript()],
      purpose: "sandbox check script test",
      // hygiene-allow real-deadline: a kill limit for a script that ends at once; it never fires.
      timeoutMs: 2_000,
      env: childEnv(tempDir(), { PATH: path }),
    },
    { clock: new FakeClock(1_000), logger: { log: () => {} } },
  );
  if (!res.ok) throw new Error(res.error.kind);
  return { out: res.value.stdout, code: res.value.exitCode };
}

const without = (name: string): Record<string, string> => {
  const copy: Record<string, string> = { ...ALL };
  delete copy[name];
  return copy;
};

test("all present: exit 0 and no output", async () => {
  expect(await script(stubs(ALL))).toEqual({ out: "", code: 0 });
});

test("a missing socat, srt or bwrap prints exactly its install line", async () => {
  const names: ("socat" | "srt" | "bwrap")[] = ["socat", "srt", "bwrap"];
  for (const name of names) {
    const res = await script(stubs(without(name)));
    expect(res.code).toBe(1);
    expect(res.out.trimEnd().split("\n")).toHaveLength(1);
    expect(res.out).toStartWith(LINES[name]);
  }
});

test("a bwrap stub that exits 1 prints the user namespaces line", async () => {
  const res = await script(stubs({ ...ALL, bwrap: "exit 1" }));
  expect(res.code).toBe(1);
  expect(res.out).toStartWith(LINES.ns);
  expect(res.out.trimEnd().split("\n")).toHaveLength(1);
});

test("realProbe.sandboxHost runs bwrap from env's PATH with env as its environment", async () => {
  expect(realProbe.sandboxHost).toBeDefined();
  const marker = join(tempDir(), "bwrap-ran");
  const dir = stubs({
    ...ALL,
    bwrap: 'printf run > "$DEVD_MARKER"',
  });
  const res = await realProbe.sandboxHost?.(
    { PATH: dir, DEVD_MARKER: marker },
    { clock: new FakeClock(1_000), logger: { log: () => {} } },
  );
  expect(res).toEqual({ ok: true });
  expect(existsSync(marker)).toBe(true);
});
