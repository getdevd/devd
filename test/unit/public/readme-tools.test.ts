import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { INIT_TOOLS } from "../../../src/cli/init.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { TOOLS, toolsNeededOf } from "../../../src/sessions/machine.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";

/** The section "What you need" of the README, with white space made one space. */
function need(): string {
  const text = readFileSync(join(REPO_ROOT, "README.md"), "utf8");
  const part = text.split(/^## /m).find((p) => p.startsWith("What you need\n")) ?? "";
  return part.replace(/\s+/g, " ");
}

const noDb: Pick<Config, "db_path"> = { db_path: "/nonexistent/devd-readme-tools/devd.db" };
const codexFirst: Config = { ...noDb, reviewers: { default: [{ tool: "codex" }] } };
const needed = (c: Config) => toolsNeededOf(c, {}, new FakeClock(1));
const names = (section: string, word: string) => section.includes(`\`${word}\``);

describe("README section 'What you need' names each tool that devd init asks for", () => {
  const section = need();
  test("the section exists", () => expect(section.length).toBeGreaterThan(0));
  for (const t of INIT_TOOLS) test(`init tool ${t}`, () => expect(names(section, t)).toBe(true));
  for (const t of ["strace", "bwrap", "socat", "srt"])
    test(`Linux tool ${t}`, () => expect(names(section, t)).toBe(true));
  test("the browser", () => expect(section.toLowerCase()).toContain("browser"));
  test("each session tool of the default configuration", () => {
    const tools = needed(noDb);
    expect(tools).toContain("shellcheck");
    expect(tools).toContain("gitleaks");
    expect(tools).not.toContain("codex");
    for (const t of tools) expect(names(section, t)).toBe(true);
  });
  test("codex is a need only when a first reviewer uses it", () => {
    expect(TOOLS).toContain("codex");
    expect(needed(codexFirst)).toContain("codex");
    expect(
      needed({ ...noDb, reviewers: { default: [{ tool: "claude" }, { tool: "codex" }] } }),
    ).not.toContain("codex");
    expect(names(section, "codex")).toBe(true);
    expect(section).toMatch(/first reviewer/i);
    expect(section).toMatch(/fallback/i);
  });
  test("a missing store gives TOOLS, and codex stays conditional on a first reviewer", () => {
    expect(needed(noDb)).toEqual(TOOLS.filter((t) => t !== "codex"));
    expect(needed(codexFirst)).toEqual(TOOLS);
    expect(section).toMatch(/missing or unreadable store falls back to the full list/);
    expect(section).toMatch(/`codex`, only when the first reviewer of some review kind is Codex/);
  });
  test("session tools follow the machine needs that apply to every machine", () => {
    expect(section).toMatch(/follow the machine needs that apply to every machine/);
  });
  test("it says that devd init prints the install command and that some tools are Linux only", () => {
    expect(section).toContain("install command");
    expect(section).toContain("Linux only");
  });
});
