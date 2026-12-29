import { describe, expect, test } from "bun:test";
import { ok } from "../../../src/core/result.ts";
import { syncMachine } from "../../../src/machines/sync.ts";
import type { Transport } from "../../../src/remote/transport.ts";
import { ran } from "../../helpers/fake-transport.ts";

function rig(reads: string[]) {
  const calls: string[][] = [];
  let target = "";
  const transport: Transport = {
    async exec(_m, argv) {
      if (argv[0] === "gh") return ran(127); // no gh: the old install path
      calls.push([...argv]);
      // The plugin is always at the requested version.
      const plugin = `  ❯ devd-next@devd-next\n    Version: ${target}\n`;
      const out = argv[0] === "devd" ? (reads.shift() ?? "") : argv[0] === "claude" ? plugin : "";
      return ok({
        exitCode: 0,
        stdout: out,
        stderr: "",
        pid: 1,
        signal: null,
        timedOut: false,
        truncated: false,
        durationMs: 0,
      });
    },
  };
  const store = { getMachinePower: () => null, liveSessions: () => [] };
  return {
    calls,
    run: (v: string) => {
      target = v;
      return syncMachine("w1", v, {
        transport,
        store,
        pluginId: "devd-next@devd-next",
        releaseRepo: "o/r",
      });
    },
  };
}
const installs = (c: string[][]) => c.filter((a) => a[0] === "env").length;

describe("syncMachine never installs an older version", () => {
  test.each([
    ["0.8.26", "0.8.25"],
    ["0.8.10", "0.8.9"],
    ["0.9.0", "0.8.25"],
    ["1.0.0", "0.99.0"],
  ])("read %s with target %s is kept", async (read, target) => {
    const r = rig([read]);
    expect(await r.run(target)).toBe(`kept ${read} (newer than ${target})`);
    expect(installs(r.calls)).toBe(0);
  });

  test.each([
    ["0.8.9", "0.8.10"],
    ["0.8.25", "0.9.0"],
    ["0.99.0", "1.0.0"],
    ["0.8.24", "0.8.25"],
  ])("read %s with target %s installs", async (read, target) => {
    const r = rig([read, target]);
    expect(await r.run(target)).toBe(`installed ${read} -> ${target}`);
    expect(installs(r.calls)).toBe(1);
  });

  test("an equal read is skipped", async () => {
    const r = rig(["0.8.25"]);
    expect(await r.run("0.8.25")).toBe("ok 0.8.25");
    expect(installs(r.calls)).toBe(0);
  });

  test("goodFor accepts a kept result for the same version only", async () => {
    const mod = await import("../../../src/tick/release.ts");
    expect(mod.goodFor).toBeDefined();
    const { goodFor } = mod;
    expect(goodFor("kept 0.8.26 (newer than 0.8.25)", "0.8.25")).toBe(true);
    expect(goodFor("kept 0.8.26 (newer than 0.8.25)", "0.8.27")).toBe(false);
  });
});
