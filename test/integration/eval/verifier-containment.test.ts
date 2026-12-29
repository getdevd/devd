import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { exec } from "../../helpers/cli.ts";
import { tempDir } from "../../helpers/tmp.ts";

// Loaded inside the test, so a base without the code fails by assertion, not by a load error.
async function containment(
  writable: readonly string[],
  tmp: string,
  readOnly: readonly string[],
  shm: string,
): Promise<string[]> {
  const mod = await import("../../../src/eval/verifier.ts");
  expect("containment" in mod).toBe(true);
  return mod.containment(writable, tmp, readOnly, shm);
}

describe("the verifier eval's write boundary", () => {
  test("a process in the containment writes inside its folder and nowhere else", async () => {
    const bwrap = Bun.which("bwrap");
    expect(bwrap).not.toBeNull();
    const inside = tempDir();
    const outside = tempDir();
    const tmp = tempDir();
    const shm = tempDir();
    mkdirSync(join(inside, "sub"));
    mkdirSync(join(inside, "bin"));
    const script = [
      `echo ok > "${inside}/sub/in.txt"`,
      `echo tmp > /tmp/in-tmp.txt`,
      `echo shm > /dev/shm/in-shm.txt`,
      `echo no > "${outside}/out.txt"`,
      `echo no > "${inside}/bin/fixture.txt"`,
      "exit 0",
    ].join("; ");
    const res = await exec({
      cmd: bwrap ?? "bwrap",
      args: [...(await containment([inside], tmp, [join(inside, "bin")], shm)), "sh", "-c", script],
      purpose: "containment test",
      // hygiene-allow real-deadline: a real child; a hang fails the test at this limit.
      timeoutMs: 20_000,
    });
    expect(res.exitCode).toBe(0);
    expect(readFileSync(join(inside, "sub", "in.txt"), "utf8")).toBe("ok\n");
    // /tmp is the scanned folder, and a write outside or into a read-only fixture folder fails.
    expect(readFileSync(join(tmp, "in-tmp.txt"), "utf8")).toBe("tmp\n");
    expect(readFileSync(join(shm, "in-shm.txt"), "utf8")).toBe("shm\n");
    expect(existsSync(join(outside, "out.txt"))).toBe(false);
    expect(existsSync(join(inside, "bin", "fixture.txt"))).toBe(false);
  });
});
