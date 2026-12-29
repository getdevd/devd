/**
 * scripts/audit.sh against the live advisory service. Not part of `bun test`: its
 * result depends on the service and its database, so it runs only on purpose:
 *
 *   bun run test:live:audit
 *
 * Prerequisites, checked first: DEVD_LIVE=1 and network access. The default suite uses
 * the recorded responses next to the fixture lockfiles (test/helpers/audit-stub.ts);
 * when this test fails because the advisories changed, record them again.
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { RECORDINGS } from "../helpers/audit-stub.ts";
import { exec, REPO_ROOT } from "../helpers/cli.ts";
import { childEnv } from "../helpers/env.ts";
import { tempDir } from "../helpers/tmp.ts";

const AUDIT_MS = 60_000;

beforeAll(() => {
  if (process.env.DEVD_LIVE !== "1") throw new Error("a live test: set DEVD_LIVE=1 to run it");
});

async function audit(lockfile: string) {
  const res = await exec({
    cmd: "bash",
    args: [join(REPO_ROOT, "scripts/audit.sh"), lockfile],
    purpose: "test: live audit of a fixture lockfile",
    timeoutMs: AUDIT_MS,
    env: childEnv(tempDir()),
  });
  return { code: res.exitCode, output: `${res.stdout}\n${res.stderr}` };
}

describe("scripts/audit.sh, live", () => {
  test(
    "the clean fixture is clean and the vulnerable one is refused",
    async () => {
      const clean = await audit(join(RECORDINGS, "clean/bun.lock"));
      expect(clean).toEqual({ code: 0, output: expect.stringContaining("No vulnerabilities") });
      const bad = await audit(join(RECORDINGS, "vulnerable/bun.lock"));
      expect(bad.code).toBe(1);
      expect(bad.output).toContain("GHSA-xvch-5gv4-984h");
    },
    2 * AUDIT_MS + 10_000,
  );
});
