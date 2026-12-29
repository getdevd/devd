import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "../../..");
const readme = readFileSync(join(root, "README.md"), "utf8");
const init = readFileSync(join(root, "plugin/commands/init.md"), "utf8");

const section = (text: string, heading: string): string => {
  const lines = text.split("\n");
  const start = lines.indexOf(heading);
  if (start < 0) return "";
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => l.startsWith("## "));
  return (end < 0 ? rest : rest.slice(0, end)).join("\n");
};

const URL = "https://raw.githubusercontent.com/getdevd/devd/main/plugin/commands/init.md";

describe("README install prompt", () => {
  const install = section(readme, "## Install");
  const prompt = install
    .split("\n")
    .filter((l) => l.startsWith(">"))
    .join(" ");
  test("holds the full address of init.md", () => {
    expect(prompt.replace(/>\s*/g, "")).toContain(URL);
  });
  test("names Claude Code and Codex and the repo in the current folder", () => {
    expect(install).toContain("Claude Code");
    expect(install).toContain("Codex");
    expect(prompt).toContain("repo in this folder");
    expect(prompt.replace(/>\s*/g, "")).toMatch(
      /Read the instructions at .*init\.md and follow them/,
    );
  });
  test("drops 'as the dedicated user'", () => {
    expect(readme).not.toContain("as the dedicated user");
  });
  test("requires Claude Code installed and logged in even for Codex", () => {
    expect(install).toMatch(/Claude Code must be installed and logged in, even when Codex/);
  });
});

describe("README known limits and uninstall", () => {
  test("known limits name the load and the Claude plan", () => {
    const beta = section(readme, "## Beta");
    expect(beta).toContain("1-minute load");
    expect(beta).toContain("cores");
    expect(beta).toContain("Claude plan");
  });
  test("uninstall names disk-cleanup.sh before deleting ~/.devd", () => {
    const un = section(readme, "## Uninstall");
    const a = un.indexOf("disk-cleanup.sh");
    expect(a).toBeGreaterThanOrEqual(0);
    expect(a).toBeLessThan(un.indexOf("rm -rf ~/.devd"));
  });
});

describe("init.md", () => {
  test("names the chief of staff, card create and card move, and the user's word", () => {
    expect(init).toContain("name of the chief of staff session");
    expect(init).toContain("empty answer: `Dave`");
    expect(init).toContain("devd card create");
    expect(init).toContain("devd card move");
    expect(init).toContain("Make no card without the user's word");
  });
  test("forbids answering the bypass question and setting either setting", () => {
    expect(init).toContain("Never answer that question for the user");
    expect(init).toContain("Never set `claude_bypass_accepted`");
    expect(init).toContain("`skipDangerousModePermissionPrompt`");
  });
});
