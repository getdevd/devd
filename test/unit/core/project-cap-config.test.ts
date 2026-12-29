import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describeConfigError, loadConfig } from "../../../src/core/config.ts";
import { tempDir } from "../../helpers/tmp.ts";

function load(cap: unknown) {
  const path = join(tempDir(), "config.json");
  writeFileSync(
    path,
    JSON.stringify({
      claude_model: "m",
      projects: { p: { repo: "/r", max_engineers: cap } },
    }),
  );
  return loadConfig(path);
}

describe("project max_engineers", () => {
  test("a positive integer loads", () => {
    const r = load(3);
    expect(r.ok && r.value.projects?.p?.max_engineers).toBe(3);
  });

  test.each([0, "3", 1.5, -1])("the value %p is refused and names the key", (bad) => {
    const r = load(bad);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(describeConfigError(r.error)).toContain("max_engineers");
  });
});
