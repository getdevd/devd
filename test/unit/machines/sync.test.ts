/** Sync compares line 1 of `devd --version` only, so the build date on line 2 changes nothing. */

import { expect, test } from "bun:test";
import { ok } from "../../../src/core/result.ts";
import { syncMachine } from "../../../src/machines/sync.ts";
import type { Transport } from "../../../src/remote/transport.ts";
import { ran } from "../../helpers/fake-transport.ts";

function run(reads: string[], target: string) {
  const installs: string[][] = [];
  const transport: Transport = {
    async exec(_m, argv) {
      if (argv[0] === "gh") return ran(127);
      if (argv[0] === "env") installs.push([...argv]);
      const stdout = argv[0] === "devd" ? (reads.shift() ?? "") : "";
      return ok({
        exitCode: 0,
        stdout,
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
  const result = syncMachine("w1", target, {
    transport,
    store,
    pluginId: undefined,
    releaseRepo: "o/r",
  });
  return { result, installs };
}

test("two-line output with the expected version on line 1 installs a changed release", async () => {
  const r = run(["0.9.0\nbuilt: 2001-02-03\n", "0.9.1\nbuilt: 2001-02-04\n"], "0.9.1");
  expect(await r.result).toBe("installed 0.9.0 -> 0.9.1");
  expect(r.installs.length).toBe(1);
});

test("two-line output with a wrong version on line 1 fails the install", async () => {
  const r = run(["0.9.0\nbuilt: 2001-02-03\n", "0.9.0\nbuilt: 2001-02-03\n"], "0.9.1");
  expect(await r.result).toStartWith("failed: still 0.9.0 after install");
});
