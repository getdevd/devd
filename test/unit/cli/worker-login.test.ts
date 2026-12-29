import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { workerClient } from "../../../src/remote/worker.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { ran } from "../../helpers/fake-transport.ts";
import { routedTransport } from "../../helpers/fake-worker.ts";
import { fakeProbe } from "../../helpers/preflight.ts";
import { tempDir } from "../../helpers/tmp.ts";

async function verb(loggedIn: boolean, installed = true) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ claude_model: "claude-opus-5-5" }),
  );
  let out = "";
  const deps: CliDeps = {
    clock: new FakeClock(1),
    env: { HOME: home, PATH: "/bin" },
    cwd: "/nonexistent",
    out: (t) => {
      out += t;
    },
    err: () => {},
    which: (c) => (c === "claude" ? "/bin/claude" : null),
    probe: fakeProbe({
      claudeLoggedIn: async () => loggedIn,
      claudeInstalled: async () => installed,
    }),
    tracker: () => {
      throw new Error("no tracker");
    },
    reviewer: () => {
      throw new Error("no reviewer");
    },
    verifyResults: storedVerifyResults,
    runner: () => {
      throw new Error("no runner");
    },
    git: gitRunner,
    codeHost: () => {
      throw new Error("no code host");
    },
    readStdin: async () => "{}",
  };
  const code = await main(["worker", "login"], deps);
  return { code, out };
}

describe("devd worker login", () => {
  test("prints logged_in true when the probe says so", async () => {
    expect(await verb(true)).toEqual({ code: 0, out: '{"logged_in":true}\n' });
  });
  test("prints logged_in false when the probe says so", async () => {
    expect(await verb(false)).toEqual({ code: 0, out: '{"logged_in":false}\n' });
  });
  test("prints logged_in false when claude is not installed", async () => {
    expect(await verb(true, false)).toEqual({ code: 0, out: '{"logged_in":false}\n' });
  });
});

describe("workerClient login", () => {
  const reply = async (stdout: string, exit = 0) => {
    const transport = routedTransport(() => ran(exit, stdout));
    const client = workerClient(transport);
    expect(client.login).toBeDefined();
    const res = await client.login("w1");
    return { res, transport };
  };

  test("runs verb login with an empty request", async () => {
    const { res, transport } = await reply('{"logged_in":true}\n');
    expect(res).toEqual({ ok: true, value: { logged_in: true } });
    expect(transport.calls[0]?.argv).toEqual(["devd", "worker", "login"]);
    expect(transport.calls[0]?.opts.stdin).toBe("{}");
  });
  test("parses false", async () => {
    expect((await reply('{"logged_in":false}')).res).toEqual({
      ok: true,
      value: { logged_in: false },
    });
  });
  test.each(['{"logged_in":"no"}', "null", "[]", "{}", '{"logged_in":true,"x":1}', "not json", ""])(
    "a bad reply %p is an error",
    async (stdout) => {
      expect((await reply(stdout)).res.ok).toBe(false);
    },
  );
  test("exit 2 is an error even with a valid reply", async () => {
    expect((await reply('{"logged_in":true}', 2)).res.ok).toBe(false);
  });
  test("exit 2 with no output is an error", async () => {
    expect((await reply("", 2)).res.ok).toBe(false);
  });
});
