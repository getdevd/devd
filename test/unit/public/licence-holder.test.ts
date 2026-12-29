import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "../../helpers/paths.ts";

describe("licence holder", () => {
  test("line 3 of LICENSE names a holder and the manifest states MIT", () => {
    const text = readFileSync(join(REPO_ROOT, "LICENSE"), "utf8");
    const line3 = text.split("\n")[2] ?? "";
    expect(line3.startsWith("Copyright (c) 2026 ")).toBe(true);
    expect(line3).not.toBe("Copyright (c) 2026 devd contributors");
    expect(text).toContain("MIT License");
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));
    expect(pkg.license).toBe("MIT");
  });
});
