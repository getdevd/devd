import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "../../helpers/paths.ts";
import {
  boundaryChecks,
  docChecks,
  LINUX_LINE,
  MACOS_LINE,
} from "../../helpers/readme-permissions.ts";

const read = (p: string) => readFileSync(join(REPO_ROOT, p), "utf8");

describe("README and SECURITY state the permission model", () => {
  const checks = docChecks(
    { readme: read("README.md"), security: read("SECURITY.md") },
    read("src/sessions/claude/launch.ts"),
  );
  test("there are checks to run", () => {
    expect(checks.length).toBeGreaterThan(30);
  });
  for (const c of checks) test(c.what, () => expect(c.ok).toBe(true));
});

describe("the doctor line check", () => {
  const docs = { readme: read("README.md"), security: read("SECURITY.md") };
  test("both documents hold the macOS and the Linux write boundary text", () => {
    for (const line of [MACOS_LINE, LINUX_LINE])
      for (const c of boundaryChecks(docs, line)) expect(c.ok).toBe(true);
  });
  test("a text that devd does not print is not in the documents", () => {
    for (const c of boundaryChecks(docs, "write boundary text that devd never prints"))
      expect(c.ok).toBe(false);
  });
});
