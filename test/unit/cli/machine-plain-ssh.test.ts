import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { placeEngineer } from "../../../src/sessions/place.ts";
import { type Canned, fakeTransport, ran } from "../../helpers/fake-transport.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { TEST_VERSION } from "../../helpers/preflight.ts";
import { tempDir } from "../../helpers/tmp.ts";

// Loaded here, so a base without the check fails by assertion, not at load.
const sandboxMod = await import("../../../src/sessions/claude/sandbox.ts").catch(() => null);
const sandboxCheckScript = (): string => sandboxMod?.sandboxCheckScript() ?? "no sandbox check";

const PLAIN = ["--ssh", "dev@box.net", "--key", "/k/box"];
const DF_OK =
  "Filesystem 1024-blocks Used Available Capacity Mounted\n/dev/x 100 1 20971520 1% /\n";
const answer = (argv: string[], result: Canned["result"]): Canned => ({
  machine: "box",
  argv,
  result,
});
const GOOD: Canned[] = [
  answer(["sh", "-c", sandboxCheckScript()], ran(0)),
  answer(["uname", "-s"], ran(0, "Linux\n")),
  answer(["df", "-Pk", "."], ran(0, DF_OK)),
];

function rig(
  table: Canned[] = GOOD,
  config: unknown = { claude_model: "m", machines: { hq: { slots: 4 } } },
) {
  const home = tempDir();
  const clock = new FakeClock(1_000);
  mkdirSync(join(home, ".devd"));
  const path = join(home, ".devd", "config.json");
  writeFileSync(path, JSON.stringify(config));
  const transport = fakeTransport(table);
  let out = "";
  let err = "";
  const never = (what: string) => (): never => {
    throw new Error(`no ${what}`);
  };
  const deps: CliDeps = {
    clock,
    env: { HOME: home },
    cwd: home,
    out: (t: string) => {
      out += t;
    },
    err: (t: string) => {
      err += t;
    },
    which: () => null,
    tracker: never("tracker"),
    reviewer: never("reviewer"),
    verifyResults: never("verify results"),
    runner: never("runner"),
    codeHost: never("code host"),
    git: never("git"),
    readStdin: async () => "",
    version: TEST_VERSION,
    transport,
    providers: never("provider"),
  };
  const run = async (args: string[]) => {
    const mod = await import("../../../src/cli/machine.ts").catch(() => null);
    expect(mod?.machineCommand).toBeDefined();
    return (mod?.machineCommand ?? (async () => -1))(args, deps);
  };
  const runningRows = () => {
    const store = Store.open(join(home, ".devd", "devd.db"), clock);
    if (!store.ok) throw new Error("store");
    try {
      return store.value.runningSessions();
    } finally {
      store.value.close();
    }
  };
  const config_ = () => JSON.parse(readFileSync(path, "utf8"));
  const startSession = (machine: string, id = "s1") => {
    const store = Store.open(join(home, ".devd", "devd.db"), clock);
    if (!store.ok) throw new Error("store");
    insertOpen(store.value, {
      session_id: id,
      name: `eng:${id}`,
      role: "engineer",
      card_id: id.toUpperCase(),
      project: "p",
      runtime: "fake",
      handle: "h",
      machine,
      cwd: "/",
      status: "running",
      started_at: 1,
    });
    store.value.close();
  };
  return {
    run,
    runningRows,
    path,
    config: config_,
    out: () => out,
    err: () => err,
    transport,
    startSession,
  };
}

describe("devd machine add --ssh", () => {
  test("stores ssh with a port and no provider, after reach, OS and disk checks", async () => {
    const r = rig();
    expect(await r.run(["add", "box", ...PLAIN, "--port", "2222"])).toBe(0);
    expect(r.config().machines.box).toEqual({
      slots: 1,
      ssh: { host: "box.net", user: "dev", key: "/k/box", port: 2222 },
    });
    expect(r.transport.calls.map((c) => c.argv[0])).toEqual(["uname", "df", "sh"]);
  });

  test("a refusal writes nothing", async () => {
    const cases: Canned[][] = [
      [answer(["uname", "-s"], ran(0, "Darwin\n"))],
      [answer(["uname", "-s"], ran(255, "", "no route"))],
      [
        answer(["uname", "-s"], ran(0, "Linux\n")),
        answer(["df", "-Pk", "."], ran(0, DF_OK.replace("20971520", "1000"))),
      ],
    ];
    for (const table of cases) {
      const r = rig(table);
      const before = JSON.stringify(r.config());
      expect(await r.run(["add", "box", ...PLAIN])).toBe(1);
      expect(JSON.stringify(r.config())).toBe(before);
    }
  });

  test("a failing sandbox check refuses the add and writes nothing", async () => {
    const r = rig([
      answer(
        ["sh", "-c", sandboxCheckScript()],
        ran(1, "install sandbox bwrap: sudo apt-get install -y bubblewrap\n"),
      ),
      ...GOOD.slice(1),
    ]);
    const before = JSON.stringify(r.config());
    expect(await r.run(["add", "box", ...PLAIN])).toBe(1);
    expect(r.err()).toBe(
      "devd machine add: sandbox: install sandbox bwrap: sudo apt-get install -y bubblewrap\n",
    );
    expect(JSON.stringify(r.config())).toBe(before);
  });

  test("GCE flags only come whole, and never with --ssh", async () => {
    for (const extra of [
      ["--gce", "vm1"],
      ["--gce", "vm1", "--project", "p", "--zone", "z", "--account", "a"],
      ["--host", "h"],
    ]) {
      const r = rig();
      expect(await r.run(["add", "box", ...PLAIN, ...extra])).toBe(2);
      expect(await r.run(["add", "box", "--key", "/k", ...extra])).toBe(2);
      expect(r.transport.calls).toEqual([]);
      expect(r.config().machines.box).toBeUndefined();
    }
  });
});

describe("devd machine slots and remove", () => {
  const CONFIG = {
    claude_model: "m",
    machines: {
      hq: { slots: 4 },
      box: { slots: 3, ssh: { host: "box.net", user: "dev", key: "/k/box" } },
    },
  };

  test("slots sets the count and prints a suggestion", async () => {
    const r = rig(GOOD, CONFIG);
    expect(await r.run(["slots", "box", "5"])).toBe(0);
    expect(r.config().machines.box.slots).toBe(5);
    expect(r.out()).toContain("suggestion:");
    expect(await r.run(["slots", "box", "0"])).toBe(2);
    expect(await r.run(["slots", "nope", "2"])).toBe(1);
    expect(r.config().machines.box.slots).toBe(5);
  });

  test("lowering slots below the running sessions touches no session", async () => {
    const r = rig(GOOD, CONFIG);
    r.startSession("box");
    r.startSession("box", "s2");
    expect(await r.run(["slots", "box", "1"])).toBe(0);
    expect(r.out()).toContain("no new session starts");
    expect(r.transport.calls).toEqual([]);
    // Both sessions still run, and a placement at the lowered limit finds no room on the box.
    const rows = r.runningRows();
    expect(rows.map((x) => x.status)).toEqual(["running", "running"]);
    const config = loadConfig(r.path);
    if (!config.ok) throw new Error("config");
    const placed = placeEngineer({
      machines: { box: config.value.machines?.box ?? { slots: 0 } },
      project: "p",
      running: rows,
      reachable: new Set(["box"]),
      excludeHq: true,
    });
    expect(placed.ok).toBe(false);
  });

  test("remove is refused while sessions run, unless forced", async () => {
    const r = rig(GOOD, CONFIG);
    r.startSession("box");
    expect(await r.run(["remove", "box"])).toBe(1);
    expect(r.config().machines.box).toBeDefined();
    expect(await r.run(["remove", "box", "--force"])).toBe(0);
    expect(r.config().machines.box).toBeUndefined();
    expect(await r.run(["remove", "hq"])).toBe(1);
  });

  test("remove drops an idle machine", async () => {
    const r = rig(GOOD, CONFIG);
    expect(await r.run(["remove", "box"])).toBe(0);
    expect(Object.keys(r.config().machines)).toEqual(["hq"]);
  });
});
