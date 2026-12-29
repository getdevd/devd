import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import { join } from "node:path";
import type { CliDeps, InitLinearApi } from "../../../src/cli/deps.ts";
import { ensureKeys } from "../../../src/cli/init-key.ts";
import { linearStep } from "../../../src/cli/init-linear.ts";
import { detachedRecoveryEnv } from "../../../src/cli/message-delivery.ts";
import { specProject } from "../../../src/cli/review-spec-project.ts";
import { main } from "../../../src/cli/router.ts";
import { projectStages } from "../../../src/cli/sessions.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { err } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { Transport, TransportError } from "../../../src/remote/transport.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { settleUnsetKeys } from "../../../src/tick/unset-keys.ts";
import { openCardAccess } from "../../../src/trackers/cards.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { ran } from "../../helpers/fake-transport.ts";
import { fileRecorder } from "../../helpers/key-recorder.ts";
import { fakeProbe } from "../../helpers/preflight.ts";
import { queueMove } from "../../helpers/stage-moves.ts";
import { tempDir } from "../../helpers/tmp.ts";

/**
 * No worker command reads a tracker key. A worker home holds a canary key in its poll env
 * file and in its `linear.key_file`; the env records every lookup of the key name; the
 * filesystem layer records every read of the two key files, whoever makes it. Each case
 * runs a worker command and must read nothing, build no tracker, and leak no canary. The
 * same case on HQ shows the recorders see its read.
 */
const NAME = "DEVD_TEST_LINEAR_KEY";
const CANARY = `CANARY-${crypto.randomUUID()}`;
const STATES = { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" };
const CONNECTIONS = {
  c: { kind: "linear", workspace: "w", team: "A", api_key_env: NAME, states: STATES },
};
const NOT_RUN = () => {
  throw new Error("not used");
};

type Seen = {
  files: string[];
  envLookups: number;
  builds: number;
  apiCalls: number;
  hqCalls: string[][];
  text: string;
};

function world(worker: boolean) {
  const home = tempDir();
  const devd = join(home, ".devd");
  fs.mkdirSync(devd);
  const keyFile = join(home, "linear.key");
  const pollEnv = join(devd, "poll.env");
  fs.writeFileSync(keyFile, `${CANARY}\n`);
  fs.writeFileSync(pollEnv, `${NAME}=${CANARY}\n`);
  const config = {
    connections: CONNECTIONS,
    projects: { p: { repo: "/r", connection: "c", spec: { rounds: 3 } } },
    linear: { key_file: keyFile },
    ...(worker ? { hq: { host: "hq.invalid", user: "nobody", key: join(home, "no-key") } } : {}),
  };
  fs.writeFileSync(join(devd, "config.json"), JSON.stringify(config));
  const dbPath = join(devd, "devd.db");
  const opened = Store.open(dbPath, new FakeClock(1_000));
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.saveCardText({
    card_id: LinearId.parse("A-1"),
    connection: "c",
    title: "t",
    description: "d",
    saved_at: 5,
  });
  store.insertSession({
    session_id: "eng-1",
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p",
    machine: "m",
    runtime: "claude",
    handle: "eng-1",
    cwd: "/w",
    status: "running",
    started_at: 1,
    secret_hash: hashSessionSecret("secret"),
  });
  const followup = store.addFollowup("c", "A-1", "Fix criterion 1 of A-1");
  queueMove(store, "c", LinearId.parse("A-1"), "in_review");
  store.appendEvent("tick.error", { connection: "c", error: "unset" });
  const message = store.addMessage({
    kind: "session-tell",
    type: "message",
    from: "tl:p",
    to: "eng:A-1",
    text: "hi",
  });
  const before = { key: fs.readFileSync(keyFile, "utf8"), poll: fs.readFileSync(pollEnv, "utf8") };

  const seen: Seen = { files: [], envLookups: 0, builds: 0, apiCalls: 0, hqCalls: [], text: "" };
  const tracker = new FakeTracker([
    { id: "s-todo", name: "Todo" },
    { id: "s-prog", name: "In Progress" },
    { id: "s-review", name: "In Review" },
    { id: "s-done", name: "Done", type: "completed" },
  ]);
  tracker.put("A-1", "In Progress");
  const { factory, built } = fakeFactory({ c: tracker });
  const transport: Transport = {
    async exec(_machine, argv) {
      seen.hqCalls.push([...argv]);
      return err<TransportError>({ kind: "spawn-failed", executable: "ssh", detail: "no call" });
    },
  };
  const api: InitLinearApi = {
    workspace: async () => {
      seen.apiCalls++;
      return "w";
    },
    teams: async () => {
      seen.apiCalls++;
      return [{ id: "t", name: "A", key: "AAA" }];
    },
    createTeam: async () => ({ id: "t", name: "A", key: "AAA" }),
    projects: async () => [],
    createProject: async () => ({ id: "p", name: "P" }),
    milestones: async () => [],
    states: async () => [],
    createState: async () => ({ id: "s", name: "S" }),
  };

  /** An env that holds `values` and counts lookups of the key name. A spread skips an absent name. */
  function envOf(values: Record<string, string>): Record<string, string> {
    const base: Record<string, string> = { HOME: home, PATH: "/usr/bin", ...values };
    return new Proxy(base, {
      get(target, prop) {
        if (prop === NAME) seen.envLookups++;
        return typeof prop === "string" ? target[prop] : undefined;
      },
      has(target, prop) {
        if (prop === NAME) seen.envLookups++;
        return prop in target;
      },
    });
  }

  function depsOf(values: Record<string, string> = {}): CliDeps {
    return {
      clock: new FakeClock(1_000),
      env: envOf(values),
      cwd: "/nonexistent",
      out: (t) => {
        seen.text += t;
      },
      err: (t) => {
        seen.text += t;
      },
      which: () => "/opt/bin/devd",
      tracker: factory,
      reviewer: NOT_RUN,
      verifyResults: storedVerifyResults,
      runner: NOT_RUN,
      git: gitRunner,
      codeHost: NOT_RUN,
      readStdin: async () => "",
      transport,
      probe: fakeProbe({ platform: "linux" }),
      exec: async () => ran(0),
      initKeyIo: {
        prompt: async () => {
          seen.apiCalls++;
          return "";
        },
        read: async () => {
          seen.apiCalls++;
          return null;
        },
      },
      initLinearIo: { ask: async () => "A", api: () => api },
    };
  }

  const configValue = () => {
    const loaded = loadConfig(join(devd, "config.json"));
    if (!loaded.ok) throw new Error("config");
    return loaded.value;
  };

  return {
    home,
    keyFile,
    pollEnv,
    store,
    followup,
    message,
    seen,
    built,
    before,
    depsOf,
    configValue,
  };
}

type World = ReturnType<typeof world>;
type Read = "fs" | "env" | "build";

/** Each worker command, and the kind of read it makes on HQ. */
const CASES: readonly { name: string; hq: Read; run: (w: World) => Promise<unknown> }[] = [
  {
    name: "card list",
    hq: "build",
    run: (w) => main(["card", "list", "--project", "p"], w.depsOf()),
  },
  {
    name: "card comment --closeout, sessionless",
    hq: "fs",
    run: (w) => main(["card", "comment", "A-1", "x", "--closeout", "--project", "p"], w.depsOf()),
  },
  {
    name: "tracker projects",
    hq: "env",
    run: (w) => main(["tracker", "projects", "--project", "p"], w.depsOf()),
  },
  {
    name: "followup file, sessionless",
    hq: "env",
    run: (w) =>
      main(
        ["followup", "file", String(w.followup), "--type", "bug", "--priority", "low"],
        w.depsOf(),
      ),
  },
  { name: "poll --install", hq: "fs", run: (w) => main(["poll", "--install"], w.depsOf()) },
  {
    name: "queued moves, sessionless, as a TL",
    hq: "fs",
    run: (w) => projectStages(w.depsOf({ DEVD_ROLE: "tl" }), w.store, "devd sessions"),
  },
  {
    name: "review-spec project lookup, as a TL",
    hq: "fs",
    run: (w) =>
      specProject(
        w.configValue(),
        LinearId.parse("A-1"),
        w.depsOf({ DEVD_ROLE: "tl" }),
        "p",
        false,
      ),
  },
  { name: "init key check", hq: "fs", run: (w) => ensureKeys(w.depsOf()) },
  { name: "init Linear step", hq: "fs", run: (w) => linearStep(w.depsOf()) },
  {
    name: "unset-key settlement",
    hq: "env",
    run: async (w) =>
      settleUnsetKeys({ store: w.store, config: w.configValue(), env: w.depsOf().env }),
  },
  {
    name: "recovery delivery",
    hq: "env",
    run: async (w) =>
      detachedRecoveryEnv(w.message, "eng:A-1", w.depsOf().env, new FakeClock(1_000)),
  },
];

let files: ReturnType<typeof fileRecorder> | null = null;
afterEach(() => {
  files?.restore();
  files = null;
});

async function runCase(worker: boolean, c: (typeof CASES)[number]) {
  const w = world(worker);
  files = fileRecorder([w.keyFile, w.pollEnv]);
  const out = await c.run(w);
  w.seen.files = [...files.seen()];
  files.restore();
  files = null;
  w.seen.builds = w.built.length;
  return { w, out };
}

describe("a worker reads no tracker key", () => {
  beforeEach(() => {
    expect(CANARY.startsWith("CANARY-")).toBe(true);
  });

  for (const c of CASES) {
    test(c.name, async () => {
      const { w, out } = await runCase(true, c);
      expect(w.seen.files).toEqual([]);
      expect(w.seen.envLookups).toBe(0);
      expect(w.seen.builds).toBe(0);
      expect(w.seen.apiCalls).toBe(0);
      expect(JSON.stringify(w.seen.hqCalls)).not.toContain(CANARY);
      expect(w.seen.text).not.toContain(CANARY);
      expect(JSON.stringify(out ?? null)).not.toContain(CANARY);
      expect(fs.readFileSync(w.keyFile, "utf8")).toBe(w.before.key);
      expect(fs.readFileSync(w.pollEnv, "utf8")).toBe(w.before.poll);
    });
  }

  test("the Linear step reads nothing when the raw config names hq but does not validate", async () => {
    const w = world(true);
    const file = join(w.home, ".devd", "config.json");
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    // A connection without its states fails validation; the raw config still has hq.
    raw.connections.c = { kind: "linear", api_key_env: NAME };
    fs.writeFileSync(file, JSON.stringify(raw));
    expect(loadConfig(file).ok).toBe(false);
    files = fileRecorder([w.keyFile, w.pollEnv]);
    await linearStep(w.depsOf());
    expect(files.seen()).toEqual([]);
    expect(w.seen.apiCalls).toBe(0);
    expect(w.seen.text).toContain("workers have no tracker key");
  });

  test("init on a worker reaches its later steps without a prompt", async () => {
    const w = world(true);
    expect(await ensureKeys(w.depsOf())).toBe(true);
    expect(w.seen.apiCalls).toBe(0);
    expect(w.seen.text).toContain("workers have no tracker key");
  });
});

describe("the same commands on HQ read a key, so the recorders see a read", () => {
  for (const c of CASES) {
    test(c.name, async () => {
      const { w } = await runCase(false, {
        ...c,
        run: (x) => c.run(c.hq === "env" ? withKey(x) : x),
      });
      if (c.hq === "fs") expect(w.seen.files.length).toBeGreaterThan(0);
      if (c.hq === "env") expect(w.seen.envLookups).toBeGreaterThan(0);
      if (c.hq === "build") expect(w.seen.builds + w.seen.envLookups).toBeGreaterThan(0);
    });
  }
});

describe("a worker keeps its keyless card access", () => {
  test("in a session and outside one: the keyless access, and no build", () => {
    const w = world(true);
    const config = w.configValue();
    for (const env of [{ DEVD_SESSION_ID: "eng-1" }, {}]) {
      const access = openCardAccess(config, "p", env, () => {
        throw new Error("no build");
      });
      expect(access.ok && "keyless" in access.value).toBe(true);
    }
  });
});

/** The world with the key in env: an env reader on HQ looks it up. */
function withKey(w: World): World {
  return { ...w, depsOf: (values = {}) => w.depsOf({ [NAME]: "hq-key", ...values }) };
}
