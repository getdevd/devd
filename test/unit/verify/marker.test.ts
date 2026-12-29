import { describe, expect, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { markerLive, markerPath, removeMarker, writeMarker } from "../../../src/verify/marker.ts";
import { tempDir } from "../../helpers/tmp.ts";

function raw(dir: string, card: string, text: string) {
  mkdirSync(join(dir, "verify-running"), { recursive: true });
  writeFileSync(markerPath(dir, card), text);
}

describe("verify marker", () => {
  test("write creates the directory and an encoded file; remove deletes it", () => {
    const dir = tempDir();
    writeMarker(dir, "A/1 b", 42, 7);
    expect(readdirSync(join(dir, "verify-running"))).toEqual(["A%2F1%20b.json"]);
    expect(JSON.parse(readFileSync(markerPath(dir, "A/1 b"), "utf8"))).toEqual({
      pid: 42,
      started_at: 7,
    });
    removeMarker(dir, "A/1 b");
    expect(readdirSync(join(dir, "verify-running"))).toEqual([]);
  });

  test("not live: no file, bad JSON, bad pid", () => {
    const dir = tempDir();
    expect(markerLive(dir, "A-1")).toBe(false);
    raw(dir, "A-1", "{nope");
    expect(markerLive(dir, "A-1")).toBe(false);
    for (const pid of ["0", "-1", '"12"']) {
      raw(dir, "A-1", `{"pid": ${pid}}`);
      expect(markerLive(dir, "A-1")).toBe(false);
    }
  });

  test("live for this process; an injected isAlive decides otherwise", () => {
    const dir = tempDir();
    writeMarker(dir, "A-1", process.pid, 1);
    expect(markerLive(dir, "A-1")).toBe(true);
    const seen: number[] = [];
    expect(
      markerLive(dir, "A-1", (pid) => {
        seen.push(pid);
        return false;
      }),
    ).toBe(false);
    expect(seen).toEqual([process.pid]);
  });
});
