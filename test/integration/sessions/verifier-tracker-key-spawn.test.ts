import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { type Config, loadConfig } from "../../../src/core/config.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { linuxInteractiveLaunch } from "../../../src/sessions/linux-launch.ts";
import {
  type SessionSpec,
  type SessionTarget,
  sessionEnv,
  sessionName,
} from "../../../src/sessions/runner.ts";
import { spawnSession } from "../../../src/sessions/spawn.ts";
import { gitIn } from "../../helpers/git-in.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const KEY = "lin_api_SECRETVALUE0123456789";
const OTHER = "lin_api_OTHERPROJECTKEY987654";
const CARD = LinearId.parse("C-1");
const STATES = { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" };

function load(dir: string, extra: Record<string, unknown> = {}): Config {
  const path = join(tempDir(), "config.json");
  const linear = (api_key_env: string) => ({
    kind: "linear",
    workspace: "w",
    team: "T",
    api_key_env,
    states: STATES,
  });
  writeFileSync(
    path,
    JSON.stringify({
      connections: { a: linear("A_LINEAR_API_KEY"), b: linear("B_LINEAR_API_KEY") },
      projects: { pa: { repo: dir, connection: "a" }, pb: { repo: dir, connection: "b" } },
      ...extra,
    }),
  );
  const loaded = loadConfig(path);
  if (!loaded.ok) throw new Error(JSON.stringify(loaded.error));
  return loaded.value;
}

/** Starts card C-1 as `target` for `project` and returns the spec the runner got, and its launch. */
async function start(
  target: SessionTarget,
  project: string,
  opts: { env?: Record<string, string>; extra?: Record<string, unknown> } = {},
) {
  const clock = new FakeClock(5_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const dir = tempDir();
  await gitIn(dir, "init", "-q", "-b", "main");
  writeFileSync(join(dir, "a"), "1");
  await gitIn(dir, "add", ".");
  await gitIn(dir, "commit", "-q", "-m", "one");
  const landed = await gitIn(dir, "rev-parse", "HEAD");
  store.recordMerge({ card_id: CardId.parse("C-1"), repo: dir, merge_time: 1, card_class: "1-3" });
  store.recordLandingEvent(CardId.parse("C-1"), "c", landed, { repo: dir, project });
  const config = load(dir, opts.extra);
  const home = tempDir();
  const specs: SessionSpec[] = [];
  const runner = new StubRunner();
  runner.start = async (spec) => {
    if (spec === undefined) throw new Error("no spec");
    specs.push(spec);
    const sessionId = spec.sessionId ?? crypto.randomUUID();
    return ok({ sessionId, name: sessionName(spec.target), runtime: "claude", handle: sessionId });
  };
  const res = await spawnSession(
    { target, prompt: "go", cwd: dir, env: {}, repo: dir, project, machine: "hq" },
    {
      store,
      runner,
      clock,
      logger: new MemoryLogger(clock),
      lockDir: tempDir(),
      rolesDir: tempDir(),
      projects: config.projects,
      trackerKeys: {
        config,
        env: { HOME: home, A_LINEAR_API_KEY: KEY, B_LINEAR_API_KEY: OTHER, ...opts.env },
      },
    },
  );
  store.close();
  const spec = specs[0];
  return { res, spec, home };
}

const VERIFIER: SessionTarget = { role: "engineer", card: CARD, verifier: true };
const ENGINEER: SessionTarget = { role: "engineer", card: CARD };

const envOf = (spec: SessionSpec | undefined) => (spec === undefined ? {} : sessionEnv(spec, "s1"));

test("a verifier session of a project reads that project's key by its api_key_env name", async () => {
  const { res, spec } = await start(VERIFIER, "pa");
  expect(res.ok).toBe(true);
  const env = envOf(spec);
  expect(env.A_LINEAR_API_KEY).toBe(KEY);
  expect(env.B_LINEAR_API_KEY).toBeUndefined();
});

test("the verifier of another project gets its own key and not this one", async () => {
  const env = envOf((await start(VERIFIER, "pb")).spec);
  expect(env.B_LINEAR_API_KEY).toBe(OTHER);
  expect(env.A_LINEAR_API_KEY).toBeUndefined();
});

test("an Engineer and a TL session spec hold no key", () => {
  const holds = (target: SessionTarget) => {
    const spec: SessionSpec = {
      target,
      cwd: "/x",
      rolePromptFile: "/r",
      firstMessage: "m",
      env: { HOME: "/h", PATH: "/usr/bin" },
      tools: { mcpServers: {}, allowedTools: [] },
      trackerKey: { A_LINEAR_API_KEY: KEY },
    };
    return sessionEnv(spec, "s1").A_LINEAR_API_KEY;
  };
  expect(holds(ENGINEER)).toBeUndefined();
  expect(holds({ role: "tl", project: "pa" })).toBeUndefined();
  expect(holds({ ...VERIFIER, tester: true })).toBeUndefined();
});

test("a worker config and an absent key give a verifier no key", async () => {
  const worker = await start(VERIFIER, "pa", {
    extra: { hq: { host: "h", user: "u", key: "/k" } },
  });
  expect(envOf(worker.spec).A_LINEAR_API_KEY).toBeUndefined();
  const none = await start(VERIFIER, "pa", { env: { A_LINEAR_API_KEY: "" } });
  expect(envOf(none.spec).A_LINEAR_API_KEY).toBeUndefined();
});

test("the poll env file of the devd home wins over the environment", async () => {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "poll.env"), "A_LINEAR_API_KEY=fromfile\n");
  // The start reads the key with HOME set to a home that holds the file.
  const clock = { env: { HOME: home } };
  const { spec } = await start(VERIFIER, "pa", clock);
  expect(envOf(spec).A_LINEAR_API_KEY).toBe("fromfile");
});

test("no launch argument or launch file holds the value, plain or encoded", async () => {
  const { spec } = await start(VERIFIER, "pa");
  if (spec === undefined) throw new Error("no spec");
  const plan = linuxInteractiveLaunch(spec, ["claude"], envOf(spec), {
    sessionId: "s1",
    secretPath: "/run/s1.secret",
    messagePath: "/run/s1.msg",
  });
  expect(envOf(spec).A_LINEAR_API_KEY).toBe(KEY);
  expect(plan.args).toContain("A_LINEAR_API_KEY");
  const seen = JSON.stringify([
    plan.args,
    plan.secretFile,
    plan.varsFile,
    plan.messageFile,
    plan.instructionsFile,
  ]);
  for (const form of [KEY, Buffer.from(KEY).toString("base64"), Buffer.from(KEY).toString("hex")])
    expect(seen).not.toContain(form);
  expect(plan.varsFile).toBeUndefined();
});
