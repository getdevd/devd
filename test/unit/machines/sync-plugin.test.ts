import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { err, type Result } from "../../../src/core/result.ts";
import type { RunOutput } from "../../../src/core/run.ts";
import type { SessionRow } from "../../../src/core/store.ts";
import { parsePluginList, syncMachine } from "../../../src/machines/sync.ts";
import type { ExecOptions, Transport, TransportError } from "../../../src/remote/transport.ts";
import { ran } from "../../helpers/fake-transport.ts";

type Reply = Result<RunOutput, TransportError>;
type Call = { machine: string; argv: readonly string[]; opts: ExecOptions };

const INSTALL_TEXT = readFileSync(join(import.meta.dir, "../../../scripts/install.sh"), "utf8");
const ALIAS = "w7";
const bin = (v: string): Reply => ran(0, `${v}\n`);
const plug = (v: string): Reply =>
  ran(0, `Installed plugins:\n\n  ❯ devd-next@devd-next\n    Version: ${v}\n    Scope: user\n`);
const NO_PLUGIN: Reply = ran(0, "No plugins installed.\n");
const timeout = (): Reply => err({ kind: "timeout", timeoutMs: 1 });
const unreachable = (): Reply => err({ kind: "unreachable", detail: "x" });

/** Answers each kind of call from its own queue, and records every call. */
type Script = {
  bins: readonly Reply[];
  plugins?: readonly Reply[];
  install?: Reply;
  power?: "stopped" | "stopping";
  /** The statuses of the sessions on the machine; absent: one running session. */
  sessions?: readonly SessionRow["status"][];
};

function rig(s: Script) {
  const calls: Call[] = [];
  const waits: number[] = []; // the number of calls made when each wait ran
  const bins = [...s.bins];
  const plugins = [...(s.plugins ?? [])];
  const transport: Transport = {
    async exec(machine, argv, opts) {
      if (argv[0] === "gh") return ran(127); // no gh: the old install path
      calls.push({ machine, argv, opts });
      if (argv[0] === "env") return s.install ?? ran(0);
      const next = argv[0] === "devd" ? bins.shift() : plugins.shift();
      if (next === undefined) throw new Error(`unexpected call ${argv.join(" ")}`);
      return next;
    },
  };
  const store = {
    getMachinePower: () =>
      s.power === undefined
        ? null
        : { machine: ALIAS, state: s.power, changed_at: 1, idle_polls: 0 },
    liveSessions: () =>
      (s.sessions ?? ["running"])
        .filter((status) => status !== "gone")
        .map((status) => ({ machine: ALIAS, status })),
  };
  const wait = async () => {
    waits.push(calls.length);
  };
  return {
    calls,
    waits,
    transport,
    wait,
    run: (v: string) =>
      syncMachine(ALIAS, v, {
        transport,
        store,
        pluginId: "devd-next@devd-next",
        releaseRepo: "o/r",
        wait,
      }),
    kinds: (): string[] =>
      calls.map((c) => (c.argv[0] === "env" ? "install" : c.argv[0] === "devd" ? "bin" : "plugin")),
  };
}

function checkCalls(calls: Call[], v: string) {
  for (const c of calls) {
    expect(c.machine).toBe(ALIAS);
    if (c.argv[0] === "env") {
      expect(c.argv).toEqual(["env", "DEVD_RELEASE_REPO=o/r", "bash", "-s", "--", v]);
      // hygiene-allow real-deadline: an expected value, not a wait.
      expect(c.opts).toEqual({ timeoutMs: 300_000, stdin: INSTALL_TEXT });
    } else if (c.argv[0] === "devd") {
      expect(c.argv).toEqual(["devd", "--version"]);
      // hygiene-allow real-deadline: an expected value, not a wait.
      expect(c.opts).toEqual({ timeoutMs: 20_000 });
    } else {
      expect(c.argv).toEqual(["claude", "plugin", "list"]);
      // hygiene-allow real-deadline: an expected value, not a wait.
      expect(c.opts).toEqual({ timeoutMs: 20_000 });
    }
  }
}

const V = "0.9.42";
const AFTER = ["bin", "install", "bin", "plugin"];

type Row = [name: string, script: Script, result: string, kinds: string[]];
type AfterRow = [name: string, bins: Reply[], plugins: Reply[], result: string, kinds: string[]];

describe("syncMachine skips a worker that is off and runs no session", () => {
  test.each<Row>([
    [
      "unreachable, no session",
      { bins: [unreachable()], sessions: [] },
      "skipped (offline)",
      ["bin"],
    ],
    [
      "unreachable, only gone and unreachable sessions",
      { bins: [unreachable()], sessions: ["gone", "unreachable"] },
      "skipped (offline)",
      ["bin"],
    ],
    ["timeout, no session", { bins: [timeout()], sessions: [] }, "skipped (offline)", ["bin"]],
    [
      "unreachable, a running session",
      { bins: [unreachable()], sessions: ["running", "gone"] },
      "failed: unreachable",
      ["bin"],
    ],
    [
      "key rejected, no session",
      { bins: [err({ kind: "key-rejected", detail: "x" })], sessions: [] },
      "failed: key-rejected",
      ["bin"],
    ],
  ])("%s", async (_name, script, result, kinds) => {
    const r = rig(script);
    expect(await r.run(V)).toBe(result);
    expect(r.kinds()).toEqual(kinds);
  });

  test("HQ is never offline", async () => {
    const transport: Transport = { exec: async () => unreachable() };
    const store = { getMachinePower: () => null, liveSessions: () => [] };
    expect(await syncMachine("hq", V, { transport, store })).toBe("failed: unreachable");
  });
});

describe("syncMachine decision table", () => {
  test.each<Row>([
    ["stopped", { bins: [], power: "stopped" }, "skipped (stopped)", []],
    ["stopping", { bins: [], power: "stopping" }, "skipped (stopped)", []],
    ["binary read error", { bins: [timeout()] }, "failed: timeout", ["bin"]],
    ["binary newer", { bins: [bin("0.9.43")] }, `kept 0.9.43 (newer than ${V})`, ["bin"]],
    [
      "binary none",
      { bins: [ran(1), bin(V)], plugins: [plug(V)] },
      `installed none -> ${V}`,
      ["bin", "install", "bin", "plugin"],
    ],
    [
      "binary older",
      { bins: [bin("0.9.41"), bin(V)], plugins: [plug(V)] },
      `installed 0.9.41 -> ${V}`,
      AFTER,
    ],
    [
      "binary banana",
      { bins: [bin("banana"), bin(V)], plugins: [plug(V)] },
      `installed banana -> ${V}`,
      AFTER,
    ],
    ["equal, plugin equal", { bins: [bin(V)], plugins: [plug(V)] }, `ok ${V}`, ["bin", "plugin"]],
    [
      "equal, plugin none",
      { bins: [bin(V), bin(V)], plugins: [NO_PLUGIN, plug(V)] },
      `installed plugin none -> ${V}`,
      ["bin", "plugin", "install", "bin", "plugin"],
    ],
    [
      "equal, plugin older",
      { bins: [bin(V), bin(V)], plugins: [plug("0.9.41"), plug(V)] },
      `installed plugin 0.9.41 -> ${V}`,
      ["bin", "plugin", "install", "bin", "plugin"],
    ],
    [
      "equal, plugin newer",
      { bins: [bin(V)], plugins: [plug("0.9.43")] },
      `kept plugin 0.9.43 (newer than ${V})`,
      ["bin", "plugin"],
    ],
    [
      "equal, plugin unreadable",
      { bins: [bin(V)], plugins: [ran(1), ran(1)] },
      "failed: plugin unreadable: claude plugin list exit 1",
      ["bin", "plugin", "plugin"],
    ],
    [
      "equal, plugin read timeout",
      { bins: [bin(V)], plugins: [timeout()] },
      "failed: timeout",
      ["bin", "plugin"],
    ],
  ])("%s", async (_name, script, result, kinds) => {
    const r = rig(script);
    expect(await r.run(V)).toBe(result);
    expect(r.kinds()).toEqual(kinds);
    checkCalls(r.calls, V);
  });

  test("15-digit plugin parts compare as numbers", async () => {
    const a = rig({
      bins: [bin("0.0.999999999999999"), bin("0.0.999999999999999")],
      plugins: [plug("0.0.999999999999998"), plug("0.0.999999999999999")],
    });
    expect(await a.run("0.0.999999999999999")).toBe(
      "installed plugin 0.0.999999999999998 -> 0.0.999999999999999",
    );
    const b = rig({ bins: [bin("0.0.999999999999998")], plugins: [plug("0.0.999999999999999")] });
    expect(await b.run("0.0.999999999999998")).toBe(
      "kept plugin 0.0.999999999999999 (newer than 0.0.999999999999998)",
    );
    expect(b.kinds()).toEqual(["bin", "plugin"]);
  });

  test.each(["00.9.42", "00.10.0", "1.0.1000000000000000"])(
    "binary text %s is not a version and installs",
    async (text) => {
      const r = rig({ bins: [bin(text), bin(V)], plugins: [plug(V)] });
      expect(await r.run(V)).toBe(`installed ${text} -> ${V}`);
      expect(r.kinds()).toEqual(AFTER);
      checkCalls(r.calls, V);
    },
  );

  test("an older binary with a newer plugin installs", async () => {
    const r = rig({ bins: [bin("0.9.41"), bin(V)], plugins: [plug(V)] });
    expect(await r.run(V)).toBe(`installed 0.9.41 -> ${V}`);
    expect(r.kinds()).toEqual(AFTER);
  });

  test("an install transport failure or non-zero exit returns at once", async () => {
    const a = rig({ bins: [bin("0.9.41")], install: timeout() });
    expect(await a.run(V)).toBe("failed: timeout");
    expect(a.kinds()).toEqual(["bin", "install"]);
    const b = rig({ bins: [bin(V)], plugins: [NO_PLUGIN], install: ran(3, "", "x\nboom\n") });
    expect(await b.run(V)).toBe("failed: boom");
    expect(b.kinds()).toEqual(["bin", "plugin", "install"]);
    const c = rig({ bins: [bin("0.9.41")], install: ran(4) });
    expect(await c.run(V)).toBe("failed: install.sh exit 4");
    expect(c.kinds()).toEqual(["bin", "install"]);
  });

  describe("after an install", () => {
    test.each<AfterRow>([
      ["binary transport error", [timeout()], [], "failed: timeout after install", ["bin"]],
      ["binary still old", [bin("0.9.41")], [], "failed: still 0.9.41 after install", ["bin"]],
      ["binary missing", [ran(1)], [], "failed: still none after install", ["bin"]],
      [
        "plugin transport error",
        [bin(V)],
        [timeout()],
        "failed: timeout after install",
        ["bin", "plugin"],
      ],
      [
        "plugin missing",
        [bin(V)],
        [NO_PLUGIN],
        "failed: plugin still none after install",
        ["bin", "plugin"],
      ],
      [
        "plugin newer",
        [bin(V)],
        [plug("0.9.43")],
        "failed: plugin still 0.9.43 after install",
        ["bin", "plugin"],
      ],
      [
        "plugin unreadable",
        [bin(V)],
        [plug("banana")],
        "failed: plugin unreadable after install: version banana is not major.minor.patch",
        ["bin", "plugin"],
      ],
    ])("%s", async (_n, binsAfter, pluginsAfter, result, kinds) => {
      for (const start of ["binary", "plugin"]) {
        const r =
          start === "binary"
            ? rig({ bins: [bin("0.9.41"), ...binsAfter], plugins: [...pluginsAfter] })
            : rig({ bins: [bin(V), ...binsAfter], plugins: [NO_PLUGIN, ...pluginsAfter] });
        const got = await r.run(V);
        expect(got).toBe(result);
        expect(got.startsWith("installed")).toBe(false);
        const before = start === "binary" ? ["bin", "install"] : ["bin", "plugin", "install"];
        expect(r.kinds()).toEqual([...before, ...kinds]);
        checkCalls(r.calls, V);
      }
    });
  });
});

const entry = (id: string, ...fields: string[]) =>
  [`  ❯ ${id}`, ...fields.map((f) => `    ${f}`)].join("\n");
const T = "devd-next@devd-next";

describe("parsePluginList", () => {
  test.each([
    [
      "target 0.9.42",
      `Installed plugins:\n\n${entry(T, "Version: 0.9.42", "Scope: user")}\n`,
      "0.9.42",
    ],
    ["no entries", "No plugins installed.\n", "none"],
    [
      "target among others",
      [
        entry("a@b", "Version: 1.0.0"),
        entry(T, "Version: 0.9.42"),
        entry("c@d", "Version: 2.0.0"),
      ].join("\n"),
      "0.9.42",
    ],
    [
      "two target entries",
      `${entry(T, "Version: 0.9.42")}\n${entry(T, "Version: 0.9.42")}`,
      "unreadable",
    ],
    ["two Version lines", entry(T, "Version: 0.9.42", "Version: 0.9.42"), "unreadable"],
    ["no Version", entry(T, "Scope: user"), "unreadable"],
    ["unindented Version", `  ❯ ${T}\nVersion: 0.9.42\n`, "unreadable"],
    ["no colon", entry(T, "Version 0.9.42"), "unreadable"],
    ["banana", entry(T, "Version: banana"), "unreadable"],
    ["two parts", entry(T, "Version: 1.2"), "unreadable"],
    ["extra text", entry(T, "Version: 1.2.3 extra"), "unreadable"],
    ["bare id line", `${T}\n`, "unreadable"],
    ["16 digits major", entry(T, "Version: 1000000000000000.0.0"), "unreadable"],
    ["16 digits minor", entry(T, "Version: 0.1000000000000000.0"), "unreadable"],
    ["16 digits patch", entry(T, "Version: 0.0.1000000000000000"), "unreadable"],
    ["leading zero", entry(T, "Version: 00.9.42"), "unreadable"],
    [
      "15 digits",
      entry(T, "Version: 999999999999999.999999999999999.999999999999999"),
      "999999999999999.999999999999999.999999999999999",
    ],
    ["prose naming the id", `Run claude plugin install ${T} to add it.\n`, "none"],
  ])("%s", (_n, text, want) => {
    const got = parsePluginList(0, text, T);
    expect(got.kind === "version" ? got.text : got.kind).toBe(want);
  });

  test("a non-zero exit is unreadable", () => {
    expect(parsePluginList(1, entry(T, "Version: 0.9.42"), T).kind).toBe("unreadable");
  });
});

describe("readPlugin retry", () => {
  const ID = "devd-next@devd-next";
  /** Loads `readPlugin` inside the test: a base without it fails by assertion. */
  async function readPluginFn() {
    const mod = await import("../../../src/machines/sync.ts");
    expect(mod.readPlugin).toBeDefined();
    return mod.readPlugin;
  }
  const read = async (r: ReturnType<typeof rig>) =>
    (await readPluginFn())(ALIAS, ID, {
      transport: r.transport,
      store: { getMachinePower: () => null, liveSessions: () => [] },
      wait: r.wait,
    });

  test("a non-zero then a good read returns the version after one wait", async () => {
    const r = rig({ bins: [], plugins: [ran(255), plug("1.2.3")] });
    expect(await read(r)).toEqual({ ok: true, state: { kind: "version", text: "1.2.3" } });
    expect(r.waits).toEqual([1]);
    expect(r.calls).toHaveLength(2);
  });

  test("two non-zero reads are unreadable with the second code", async () => {
    const r = rig({ bins: [], plugins: [ran(255), ran(7)] });
    expect(await read(r)).toEqual({
      ok: true,
      state: { kind: "unreadable", reason: "claude plugin list exit 7" },
    });
    expect(r.waits).toEqual([1]);
    expect(r.calls).toHaveLength(2);
  });

  test("a zero exit makes one call and no wait", async () => {
    const r = rig({ bins: [], plugins: [plug("1.2.3")] });
    expect((await read(r)).ok).toBe(true);
    expect(r.calls).toHaveLength(1);
    expect(r.waits).toEqual([]);
  });

  test("a transport error is not retried", async () => {
    const r = rig({ bins: [], plugins: [timeout()] });
    expect(await read(r)).toEqual({ ok: false, errorKind: "timeout" });
    expect(r.calls).toHaveLength(1);
    expect(r.waits).toEqual([]);
  });

  test("a bad list is not retried", async () => {
    const two =
      "  ❯ devd-next@devd-next\n    Version: 1.2.3\n  ❯ devd-next@devd-next\n    Version: 1.2.4\n";
    const r = rig({ bins: [], plugins: [ran(0, two)] });
    const got = await read(r);
    expect(got.ok && got.state.kind).toBe("unreadable");
    expect(r.calls).toHaveLength(1);
    expect(r.waits).toEqual([]);
  });

  test("a second read with a transport error or a bad list is returned", async () => {
    const a = rig({ bins: [], plugins: [ran(255), timeout()] });
    expect(await read(a)).toEqual({ ok: false, errorKind: "timeout" });
    expect(a.calls).toHaveLength(2);
    const b = rig({ bins: [], plugins: [ran(255), ran(0, "  ❯ devd-next@devd-next\n")] });
    const got = await read(b);
    expect(got.ok && got.state.kind).toBe("unreadable");
    expect(b.calls).toHaveLength(2);
  });

  test("the default wait sleeps 2000 ms through the injected sleep", async () => {
    const r = rig({ bins: [], plugins: [ran(255), plug("1.2.3")] });
    const slept: number[] = [];
    await (await readPluginFn())(ALIAS, ID, {
      transport: r.transport,
      store: { getMachinePower: () => null, liveSessions: () => [] },
      clock: {
        sleep: async (ms) => {
          slept.push(ms);
        },
      },
    });
    expect(slept).toEqual([2000]);
  });

  test("a sync retries the list after an install", async () => {
    const r = rig({
      bins: [bin(V), bin(V)],
      plugins: [plug("0.9.0"), ran(255), plug(V)],
    });
    expect(await r.run(V)).toBe(`installed plugin 0.9.0 -> ${V}`);
    expect(r.kinds().filter((k) => k === "plugin")).toHaveLength(3);
    expect(r.waits).toEqual([r.kinds().indexOf("install") + 3]);
  });
});
