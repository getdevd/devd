import { describe, expect, test } from "bun:test";
import { ok } from "../../../src/core/result.ts";
import { syncMachine } from "../../../src/machines/sync.ts";
import type { Transport } from "../../../src/remote/transport.ts";
import { ran } from "../../helpers/fake-transport.ts";

function run(reads: string[], pluginId?: string, list = "") {
  const calls: string[][] = [];
  const transport: Transport = {
    async exec(_m, argv) {
      if (argv[0] === "gh") return ran(127); // no gh: the old install path
      calls.push([...argv]);
      return ok({
        exitCode: 0,
        stdout: argv[0] === "devd" ? (reads.shift() ?? "") : argv[0] === "claude" ? list : "",
        stderr: "",
        pid: 1,
        signal: null,
        timedOut: false,
        truncated: false,
        durationMs: 0,
      });
    },
  };
  const result = (v: string) =>
    syncMachine("w1", v, {
      transport,
      store: { getMachinePower: () => null, liveSessions: () => [] },
      pluginId,
      releaseRepo: "o/r",
    });
  return { calls, result };
}

describe("syncMachine with no plugin id", () => {
  test("a binary at the version is done and the plugin is never read", async () => {
    const r = run(["0.9.5"]);
    expect(await r.result("0.9.5")).toBe("ok 0.9.5");
    expect(r.calls.some((a) => a[0] === "claude")).toBe(false);
  });
  test("an install checks the binary only", async () => {
    const r = run(["0.9.4", "0.9.5"]);
    expect(await r.result("0.9.5")).toBe("installed 0.9.4 -> 0.9.5");
    expect(r.calls.some((a) => a[0] === "claude")).toBe(false);
  });
});

describe("syncMachine with a configured plugin id", () => {
  test("only the configured id counts", async () => {
    const other = "  ❯ other@market\n    Version: 0.9.5\n";
    const done = run(["0.9.5"], "other@market", other);
    expect(await done.result("0.9.5")).toBe("ok 0.9.5");
    const wrong = run(
      ["0.9.5", "0.9.5"],
      "other@market",
      "  ❯ devd-next@devd-next\n    Version: 0.9.5\n",
    );
    expect(await wrong.result("0.9.5")).toMatch(/^failed: plugin still none/);
    expect(wrong.calls.some((a) => a[0] === "env")).toBe(true);
  });
});
