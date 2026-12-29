import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const readme = (): string => readFileSync(join(import.meta.dir, "../../../README.md"), "utf8");

// The text of the `## Beta` section, up to the next `## ` heading.
const betaSection = (): string => {
  const lines = readme().split("\n");
  const start = lines.indexOf("## Beta");
  if (start < 0) return "";
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => l.startsWith("## "));
  return (end < 0 ? rest : rest.slice(0, end)).join("\n");
};

describe("README Beta known limits", () => {
  test("the Beta section has a Known limits list", () => {
    expect(betaSection()).toContain("Known limits");
  });
  test("the entry names the sleep limit and tells the user to keep the Mac awake", () => {
    const section = betaSection();
    const after = section.slice(section.indexOf("Known limits"));
    expect(after).toContain("sleeps");
    expect(after).toContain("awake");
  });
});
