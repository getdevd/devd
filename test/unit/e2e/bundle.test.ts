import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tempDir } from "../../helpers/tmp.ts";

const load = async () => {
  const mod = await import("../../../scripts/e2e/bundle.ts").catch(() => null);
  expect(mod?.writeBundle).toBeDefined();
  expect(mod?.verifyBundle).toBeDefined();
  if (!mod) throw new Error("bundle module missing");
  return mod;
};

const parts = () => ({
  session: { id: 1 },
  verify: { ok: true },
  review: ["a"],
  landing: null,
  pmv: "PASS",
});

async function made(): Promise<{ dir: string; b: Awaited<ReturnType<typeof load>> }> {
  const b = await load();
  const dir = join(tempDir(), "b");
  b.writeBundle(dir, { machine: "m1", parts: parts() });
  return { dir, b };
}

const emptyOrAbsent = (d: string) => !existsSync(d) || readdirSync(d).length === 0;

describe("bundle", () => {
  test("writes and verifies, machine mismatch", async () => {
    const { dir, b } = await made();
    expect(b.verifyBundle(dir, "m1")).toEqual({ ok: true });
    expect(b.verifyBundle(dir, "m2")).toEqual({ ok: false, reason: "machine mismatch" });
    const man = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
    expect(man.machine).toBe("m1");
    expect(Object.keys(man.parts).sort()).toEqual([
      "landing",
      "pmv",
      "review",
      "session",
      "verify",
    ]);
    for (const [n, h] of Object.entries(man.parts)) {
      expect(h).toBe(
        createHash("sha256")
          .update(readFileSync(join(dir, `${n}.json`)))
          .digest("hex"),
      );
    }
    expect(readFileSync(join(dir, "pmv.json"), "utf8")).toBe('"PASS"\n');
  });

  test("detects edits", async () => {
    const { dir, b } = await made();
    const f = join(dir, "pmv.json");
    const orig = readFileSync(f);
    writeFileSync(f, orig.toString().replace("PASS", "PASt"));
    expect(b.verifyBundle(dir, "m1")).toEqual({ ok: false, reason: "hash mismatch" });
    writeFileSync(f, orig);
    writeFileSync(join(dir, "x.json"), "{}");
    expect(b.verifyBundle(dir, "m1")).toEqual({ ok: false, reason: "extra part" });
    unlinkSync(join(dir, "x.json"));
    writeFileSync(join(dir, "x.txt"), "");
    expect(b.verifyBundle(dir, "m1")).toEqual({ ok: false, reason: "extra part" });
    unlinkSync(join(dir, "x.txt"));
    unlinkSync(f);
    expect(b.verifyBundle(dir, "m1")).toEqual({ ok: false, reason: "missing part" });
    unlinkSync(join(dir, "manifest.json"));
    expect(b.verifyBundle(dir, "m1")).toEqual({ ok: false, reason: "missing manifest" });
  });

  test("bad manifests", async () => {
    const { dir, b } = await made();
    const man = join(dir, "manifest.json");
    const good = readFileSync(man, "utf8");
    const h = "0".repeat(64);
    const cases = [
      good.slice(0, 10),
      JSON.stringify({ parts: {} }),
      JSON.stringify({ machine: "m1", parts: [] }),
      JSON.stringify({ machine: "m1", parts: { "../x": h } }),
      JSON.stringify({ machine: "m1", parts: { pmv: 5 } }),
    ];
    for (const c of cases) {
      writeFileSync(man, c);
      expect(b.verifyBundle(dir, "m1")).toEqual({ ok: false, reason: "bad manifest" });
    }
  });

  test("refuses bad names and values before writing", async () => {
    const b = await load();
    for (const name of ["Bad", "a-b", "1a", "manifest", ""]) {
      const dir = join(tempDir(), "b");
      expect(() => b.writeBundle(dir, { machine: "m", parts: { ok: 1, [name]: 1 } })).toThrow(
        "bad part name",
      );
      expect(emptyOrAbsent(dir)).toBe(true);
    }
    for (const value of [undefined, 1n]) {
      const dir = join(tempDir(), "b");
      expect(() => b.writeBundle(dir, { machine: "m", parts: { ok: 1, v: value } })).toThrow(
        "bad part value",
      );
      expect(emptyOrAbsent(dir)).toBe(true);
    }
  });

  test("refuses $HOME/.devd", async () => {
    const b = await load();
    const home = tempDir();
    // hygiene-allow machine-env: the bundle reads $HOME; the test sets a fake one.
    const old = process.env.HOME;
    const cwd = process.cwd();
    // hygiene-allow machine-env: the bundle reads $HOME; the test sets a fake one.
    process.env.HOME = home;
    try {
      const p = { a: 1 };
      expect(() => b.writeBundle(join(home, ".devd", "b"), { machine: "m", parts: p })).toThrow();
      expect(() => b.writeBundle(`${home}/x/../.devd/b`, { machine: "m", parts: p })).toThrow();
      process.chdir(home);
      expect(() => b.writeBundle("sub/../.devd/r", { machine: "m", parts: p })).toThrow();
      expect(existsSync(join(home, ".devd"))).toBe(false);
    } finally {
      process.chdir(cwd);
      // hygiene-allow machine-env: the bundle reads $HOME; the test sets a fake one.
      process.env.HOME = old;
    }
  });

  test("refuses a non-empty directory", async () => {
    const b = await load();
    const dir = tempDir();
    mkdirSync(join(dir, "d"));
    writeFileSync(join(dir, "f"), "keep");
    expect(() => b.writeBundle(dir, { machine: "m", parts: { a: 1 } })).toThrow("dir not empty");
    expect(readdirSync(dir).sort()).toEqual(["d", "f"]);
    expect(readFileSync(join(dir, "f"), "utf8")).toBe("keep");
  });
});
