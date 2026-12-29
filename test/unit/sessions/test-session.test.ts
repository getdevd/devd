/** A session from a temporary devd home is a test session: marked name, one-hour limit. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok, type Result } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { claudeArgs, claudeLaunch } from "../../../src/sessions/claude/launch.ts";
import {
  type SessionError,
  type SessionRef,
  type SessionSpec,
  type SessionTarget,
  sessionName,
} from "../../../src/sessions/runner.ts";
import { spawnSession } from "../../../src/sessions/spawn.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ID = "0b6c2a51-6d1e-4b8e-9a43-2f7c1d2e9f10";
const HOME = "/home/u";
const OTHER_HOME = join(tempDir(), "x");
const HOMES: (string | undefined)[] = [undefined, `${HOME}/.devd`, `${HOME}/.devd/`, OTHER_HOME];

/** Starts a session of `target` through the real spawn path; returns the spec the runner got. */
async function started(
  target: SessionTarget,
  devdHome: string | undefined,
): Promise<{ spec: SessionSpec; store: Store }> {
  const clock = new FakeClock(5_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  let seen: SessionSpec | undefined;
  class Capture extends StubRunner {
    override async start(spec?: SessionSpec): Promise<Result<SessionRef, SessionError>> {
      seen = spec;
      spec?.beforeLaunch?.(ID);
      return ok({ sessionId: ID, name: sessionName(target), runtime: "claude", handle: "stub" });
    }
  }
  await spawnSession(
    {
      target,
      prompt: undefined,
      cwd: tempDir(),
      env: { HOME, PATH: "/usr/bin", DEVD_HOME: devdHome },
      repo: "/hq/repo",
      project: "p1",
      makeBrief: async () => "brief",
    },
    {
      store,
      runner: new Capture(),
      clock,
      logger: new MemoryLogger(clock),
      lockDir: tempDir(),
      rolesDir: tempDir(),
    },
  );
  if (seen === undefined) throw new Error("the runner was not started");
  return { spec: seen, store };
}

const remoteName = (args: readonly string[]) => args[args.indexOf("--remote-control") + 1];
const properties = (args: readonly string[]) => args.filter((a) => a.startsWith("--property="));

describe("test sessions", () => {
  test("the remote-control name has a test- prefix only for another home", async () => {
    const names: (string | undefined)[] = [];
    for (const home of HOMES) {
      const { spec } = await started({ role: "em" }, home);
      names.push(remoteName(claudeArgs(spec, ID, "m", false, undefined, undefined)));
    }
    expect(names).toEqual(["Dave", "Dave", "Dave", "test-Dave"]);
  });

  test("the unit has RuntimeMaxSec only on Linux and only for another home", async () => {
    const specs = new Map<string | undefined, SessionSpec>();
    for (const home of HOMES) specs.set(home, (await started({ role: "operator" }, home)).spec);
    const launch = (home: string | undefined, platform: string) => {
      const spec = specs.get(home);
      if (spec === undefined) throw new Error("no spec for the home");
      return properties(claudeLaunch(spec, { sessionId: ID, model: "m", platform }).args);
    };
    const base = launch(undefined, "linux");
    expect(base).not.toContain("--property=RuntimeMaxSec=3600");
    for (const home of HOMES.slice(1, 3)) expect(launch(home, "linux")).toEqual(base);
    expect(launch(OTHER_HOME, "linux")).toEqual([...base, "--property=RuntimeMaxSec=3600"]);
    expect(launch(OTHER_HOME, "darwin")).toEqual(launch(undefined, "darwin"));
  });

  test("an operator started in a test home is stored as ops and launched as test-ops", async () => {
    const { spec, store } = await started({ role: "operator" }, OTHER_HOME);
    const args = claudeLaunch(spec, { sessionId: ID, model: "m" }).args.join(" ");
    expect(args).toContain("--remote-control test-ops");
    expect(store.getSession(ID)?.name).toBe("ops");
  });
});
