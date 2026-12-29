import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "../../helpers/tmp.ts";

const load = async () => {
  const mod = await import("../../../scripts/e2e/provenance.ts").catch(() => null);
  expect(mod?.sha256File).toBeDefined();
  expect(mod?.collectProvenance).toBeDefined();
  if (!mod) throw new Error("provenance module did not load");
  return mod;
};

function files(a: string, b: string, c: string): [string, string, string] {
  const dir = tempDir("prov-");
  const put = (name: string, bytes: string) => {
    const p = join(dir, name);
    writeFileSync(p, bytes);
    return p;
  };
  return [put("f0", a), put("f1", b), put("f2", c)];
}

describe("sha256File", () => {
  test("hashes the file bytes", async () => {
    const { sha256File } = await load();
    const [a, b] = files("abc", "abd", "x");
    expect(sha256File(a)).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(sha256File(b)).not.toBe(sha256File(a));
  });

  test("throws on a missing file", async () => {
    const { sha256File } = await load();
    expect(() => sha256File("/nonexistent/prov-x")).toThrow("missing file: /nonexistent/prov-x");
  });
});

describe("collectProvenance", () => {
  test("returns four keys with each file's hash", async () => {
    const { collectProvenance, sha256File } = await load();
    const [binary, installer, plugin] = files("one", "two", "three");
    const r = collectProvenance({ binary, installer, plugin, machine: "box-a" });
    expect(Object.keys(r).sort()).toEqual(
      ["binary_sha256", "installer_sha256", "machine", "plugin_sha256"].sort(),
    );
    expect(r.binary_sha256).toBe(sha256File(binary));
    expect(r.installer_sha256).toBe(sha256File(installer));
    expect(r.plugin_sha256).toBe(sha256File(plugin));
    expect(new Set([r.binary_sha256, r.installer_sha256, r.plugin_sha256]).size).toBe(3);
    expect(r.machine).toBe("box-a");
  });

  test("rejects an empty machine and a missing path", async () => {
    const { collectProvenance } = await load();
    const [binary, installer, plugin] = files("one", "two", "three");
    expect(() => collectProvenance({ binary, installer, plugin, machine: "" })).toThrow(
      "empty machine",
    );
    expect(() =>
      collectProvenance({ binary, installer, plugin: "/nonexistent/plug", machine: "m" }),
    ).toThrow("missing file: /nonexistent/plug");
  });

  test("leaks no HOME or USER value", async () => {
    const { collectProvenance } = await load();
    const [binary, installer, plugin] = files("one", "two", "three");
    // hygiene-allow machine-env: the test sets sentinels to prove they do not leak.
    const oh = process.env.HOME;
    // hygiene-allow machine-env: the test sets sentinels to prove they do not leak.
    const ou = process.env.USER;
    // hygiene-allow machine-env: the test sets sentinels to prove they do not leak.
    process.env.HOME = "SENTINEL-HOME-7f3";
    // hygiene-allow machine-env: the test sets sentinels to prove they do not leak.
    process.env.USER = "SENTINEL-USER-7f3";
    try {
      const json = JSON.stringify(
        collectProvenance({ binary, installer, plugin, machine: "box-a" }),
      );
      expect(json).not.toContain("SENTINEL-HOME-7f3");
      expect(json).not.toContain("SENTINEL-USER-7f3");
    } finally {
      // hygiene-allow machine-env: the test sets sentinels to prove they do not leak.
      process.env.HOME = oh;
      // hygiene-allow machine-env: the test sets sentinels to prove they do not leak.
      process.env.USER = ou;
    }
  });
});
