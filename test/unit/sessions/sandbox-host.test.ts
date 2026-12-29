import { expect, test } from "bun:test";
import type { SandboxProbe, SandboxProgram } from "../../../src/sessions/claude/sandbox.ts";

async function load() {
  const mod = await import("../../../src/sessions/claude/sandbox.ts").catch(() => null);
  expect(mod?.sandboxHostCheck).toBeDefined();
  expect(mod?.SRT_VERSION).toBe("0.0.83");
  if (mod === null) throw new Error("no module");
  return mod;
}

function probe(over: {
  os?: "linux" | "darwin";
  missing?: SandboxProgram[];
  bwrap?: number | null;
}) {
  const runs: string[][] = [];
  const p: SandboxProbe = {
    os: over.os ?? "linux",
    has: (t) => !(over.missing ?? []).includes(t),
    run: async (argv) => {
      runs.push([...argv]);
      return over.bwrap === undefined ? 0 : over.bwrap;
    },
  };
  return { p, runs };
}

test("all present and a bwrap run that exits 0 is ok", async () => {
  const { sandboxHostCheck } = await load();
  const { p, runs } = probe({});
  expect(await sandboxHostCheck(p)).toEqual({ ok: true });
  expect(runs).toEqual([["bwrap", "--ro-bind", "/", "/", "true"]]);
});

test("each missing program gives exactly its item and fix", async () => {
  const { sandboxHostCheck, SRT_VERSION } = await load();
  const fixes = {
    bwrap: "sudo apt-get install -y bubblewrap",
    socat: "sudo apt-get install -y socat",
    srt: `bun add -g @anthropic-ai/sandbox-runtime@${SRT_VERSION} && ln -sf "$HOME/.bun/bin/srt" "$HOME/.local/bin/srt"`,
  };
  const programs: SandboxProgram[] = ["bwrap", "socat", "srt"];
  for (const what of programs) {
    const { p } = probe({ missing: [what] });
    expect(await sandboxHostCheck(p)).toEqual({
      ok: false,
      missing: [{ what, fix: fixes[what] }],
    });
  }
});

test("a missing bwrap gives no user-namespace item and runs no bwrap", async () => {
  const { sandboxHostCheck } = await load();
  const { p, runs } = probe({ missing: ["bwrap"] });
  const res = await sandboxHostCheck(p);
  expect(res.ok === false && res.missing.map((m) => m.what)).toEqual(["bwrap"]);
  expect(runs).toEqual([]);
});

test("a bwrap run that exits 1 or does not end gives user namespaces", async () => {
  const { sandboxHostCheck } = await load();
  for (const bwrap of [1, null]) {
    const res = await sandboxHostCheck(probe({ bwrap }).p);
    expect(res.ok).toBe(false);
    if (res.ok) continue;
    expect(res.missing).toHaveLength(1);
    expect(res.missing[0]?.what).toBe("user namespaces");
    expect(res.missing[0]?.fix).toContain("sudo sysctl -w kernel.unprivileged_userns_clone=1");
    expect(res.missing[0]?.fix).toContain(" # set the one your kernel has");
  }
});

test("on darwin only srt is checked and no bwrap runs", async () => {
  const { sandboxHostCheck, sandboxItems } = await load();
  expect(sandboxItems("darwin")).toEqual(["srt"]);
  expect(sandboxItems("linux")).toEqual(["bwrap", "socat", "srt", "user namespaces"]);
  const none = probe({ os: "darwin", missing: ["bwrap", "socat"], bwrap: 1 });
  expect(await sandboxHostCheck(none.p)).toEqual({ ok: true });
  expect(none.runs).toEqual([]);
  const res = await sandboxHostCheck(probe({ os: "darwin", missing: ["srt"] }).p);
  expect(res.ok === false && res.missing.map((m) => m.what)).toEqual(["srt"]);
});
