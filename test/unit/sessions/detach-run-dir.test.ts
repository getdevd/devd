import { describe, expect, test } from "bun:test";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import type { RunRequest } from "../../../src/core/run.ts";
import type { RunDirHelpers } from "../../../src/sessions/runner.ts";
import { ran } from "../../helpers/fake-transport.ts";
import { tempDir } from "../../helpers/tmp.ts";

const RUN_DIR = "/run/user/1234";
const CALLER = { HOME: "/home/u", PATH: "/usr/bin" };

function helpers(dirExists: boolean): RunDirHelpers {
  return { uid: () => 1234, exists: (path) => dirExists && path === RUN_DIR };
}

async function load() {
  const mod = await import("../../../src/sessions/claude/runner.ts").catch(() => null);
  expect(mod?.detachedEnv).toBeDefined();
  if (mod === null) throw new Error("runner is missing");
  return mod;
}

describe("detachedEnv XDG_RUNTIME_DIR default", () => {
  test("is set from the uid when the caller has none", async () => {
    const { detachedEnv } = await load();
    expect(detachedEnv(CALLER, helpers(true)).XDG_RUNTIME_DIR).toBe(RUN_DIR);
  });

  test("keeps a caller value and replaces an empty one", async () => {
    const { detachedEnv } = await load();
    const kept = detachedEnv({ ...CALLER, XDG_RUNTIME_DIR: "/custom/run" }, helpers(true));
    expect(kept.XDG_RUNTIME_DIR).toBe("/custom/run");
    const empty = detachedEnv({ ...CALLER, XDG_RUNTIME_DIR: "" }, helpers(true));
    expect(empty.XDG_RUNTIME_DIR).toBe(RUN_DIR);
  });

  test("leaves the key out when the directory is missing", async () => {
    const { detachedEnv } = await load();
    expect("XDG_RUNTIME_DIR" in detachedEnv(CALLER, helpers(false))).toBe(false);
  });

  test("keeps the handoff variables", async () => {
    const { detachedEnv } = await load();
    const env = detachedEnv(
      {
        ...CALLER,
        DEVD_SESSION_ID: "s",
        DEVD_ROLE: "engineer",
        DEVD_CARD: "C-1",
        DEVD_HQ_KEY: "k",
      },
      helpers(true),
    );
    expect(env.DEVD_HANDOFF_SESSION_ID).toBe("s");
    expect(env.DEVD_HANDOFF_ROLE).toBe("engineer");
    expect(env.DEVD_HANDOFF_CARD).toBe("C-1");
    expect(env.DEVD_HQ_KEY).toBe("k");
  });
});

describe("detach XDG_RUNTIME_DIR", () => {
  test("the systemd-run call sets the variable by name and holds the directory", async () => {
    const { createClaudeRunner } = await load();
    const clock = new FakeClock(0);
    let request: RunRequest | undefined;
    const runner = createClaudeRunner({
      clock,
      logger: new MemoryLogger(clock),
      lockDir: tempDir(),
      model: "m",
      env: CALLER,
      runDirHelpers: helpers(true),
      exec: async (req) => {
        request = req;
        return ran(0);
      },
    });
    const res = await runner.detach(["--version"]);
    expect(res.ok).toBe(true);
    const args = request?.args ?? [];
    expect(args.some((a, i) => a === "XDG_RUNTIME_DIR" && args[i - 1] === "--setenv")).toBe(true);
    expect(request?.env?.XDG_RUNTIME_DIR).toBe(RUN_DIR);
  });
});
