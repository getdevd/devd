import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "../../helpers/paths.ts";

/** The file's text; "" when it is missing, so a missing file fails by assertion, not by error. */
const read = (p: string): string =>
  existsSync(join(REPO_ROOT, p)) ? readFileSync(join(REPO_ROOT, p), "utf8") : "";
const has = (p: string): boolean => existsSync(join(REPO_ROOT, p));

describe("public project files", () => {
  test("LICENSE is MIT and the package is not private", () => {
    expect(has("LICENSE")).toBe(true);
    expect(read("LICENSE")).toContain("MIT License");
    const pkg = JSON.parse(read("package.json"));
    expect(pkg.private).toBeUndefined();
  });

  test("SECURITY, CONTRIBUTING and the templates exist", () => {
    for (const f of [
      "SECURITY.md",
      "CONTRIBUTING.md",
      ".github/PULL_REQUEST_TEMPLATE.md",
      ".github/ISSUE_TEMPLATE/bug_report.md",
      ".github/ISSUE_TEMPLATE/feature_request.md",
    ]) {
      expect(has(f)).toBe(true);
    }
    expect(read("CONTRIBUTING.md")).toContain("Signed-off-by");
  });

  test("README covers the new-user topics and HQ operations moved to docs", () => {
    const readme = read("README.md");
    for (const h of [
      "## What you need",
      "## Install",
      "## Your first task",
      "## Upgrade",
      "## Uninstall",
    ]) {
      expect(readme).toContain(h);
    }
    expect(readme).not.toContain("tick.auto_spawn");
    expect(read("docs/hq-operations.md")).toContain("tick.auto_spawn");
  });

  test("CI runs lint without owner-scan, the unit tests and eight integration parts, on pull requests", () => {
    const ci = read(".github/workflows/ci.yml");
    expect(ci).toContain("pull_request");
    expect(ci).toContain("bun run test:unit");
    expect(ci).not.toContain("bun run test:gate");
    expect(ci).toContain(`bash scripts/test-run.sh --shard=\${{ matrix.shard }}/8`);
    expect(ci).toContain("kernel.apparmor_restrict_unprivileged_userns=0");
    const shards = /shard: \[([^\]]*)\]/.exec(ci)?.[1] ?? "";
    expect(shards.split(",").map((k) => k.trim())).toEqual([
      "1",
      "2",
      "3",
      "4",
      "5",
      "6",
      "7",
      "8",
    ]);
    expect(ci).not.toContain("bun test");
    for (const pkg of ["tmux", "strace", "bubblewrap", "socat"]) expect(ci).toContain(pkg);
    const checks = /LINT_CHECKS: (\S+)/.exec(ci)?.[1] ?? "";
    expect(checks).toContain("tsc");
    expect(checks).not.toContain("owner-scan");
    expect(read(".github/workflows/dco.yml")).toContain("scripts/dco-check.sh");
  });

  test("README states no telemetry and links the network inventory", () => {
    const readme = read("README.md");
    expect(readme).toContain("sends no usage data to anyone");
    expect(readme).toContain("docs/network.md");
  });

  test("THIRD_PARTY_NOTICES lists each bundled runtime dependency with its licence", () => {
    const pkg = JSON.parse(read("package.json"));
    const text = read("THIRD_PARTY_NOTICES");
    for (const [name, version] of Object.entries(pkg.dependencies)) {
      expect(text).toContain(`## ${name} ${version}`);
    }
    expect(text).toContain("Permission is hereby granted");
  });
});

describe("network inventory", () => {
  const net = JSON.parse(read("docs/network.json") || '{"rows":[],"help_only":[]}');

  test("has one row per (tool, host)", () => {
    const keys = net.rows.map((r: { tool: string; host: string }) => `${r.tool} ${r.host}`);
    expect(new Set(keys).size).toBe(keys.length);
    for (const want of [
      "gh api.github.com",
      "devd ipapi.co",
      "curl github.com",
      "claude api.anthropic.com",
      "devd @owner-transport",
    ]) {
      expect(keys).toContain(want);
    }
    // Telegram support was removed: the owner channel is the configured HTTP transport.
    expect(keys.join("\n")).not.toContain("telegram");
    expect(read("docs/network.md")).not.toContain("telegram");
  });

  test("every row's host appears in docs/network.md", () => {
    const md = read("docs/network.md");
    for (const r of net.rows) {
      const host = r.host.replace(/^\*\./, "").replace(/^@.*/, "");
      if (host !== "") expect(md).toContain(host.split(".").slice(-2).join("."));
    }
  });

  test("help-only URLs are listed apart from the rows", () => {
    expect(net.help_only.map((h: { url: string }) => h.url)).toContain(
      "https://claude.ai/install.sh",
    );
    expect(read("docs/network.md")).toContain("## Help-only URLs");
  });
});
