import { expect, test } from "bun:test";
import { markerLive, writeMarker } from "../../../src/verify/marker.ts";
import { exec } from "../../helpers/cli.ts";
import { tempDir } from "../../helpers/tmp.ts";

test("markerLive is false for the pid of a process that has exited", async () => {
  const out = await exec({
    cmd: "sh",
    args: ["-c", "echo $$"],
    purpose: "test: a process that has exited",
    // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires, so it does not decide the result.
    timeoutMs: 1_000,
  });
  const dir = tempDir();
  const pid = Number(out.stdout.trim());
  writeMarker(dir, "A-1", pid, 1);
  // Liveness is injected so that a reused pid cannot change the result.
  const asked: number[] = [];
  expect(
    markerLive(dir, "A-1", (p) => {
      asked.push(p);
      return false;
    }),
  ).toBe(false);
  expect(asked).toEqual([pid]);
}, 4_000);
