/**
 * scripts/audit.sh with a controlled `bun audit` (test/helpers/audit-stub.ts): recorded
 * responses for the clean and the vulnerable fixture lockfile. The tests prove what the
 * script owns: it audits a copy of the given lockfile at --audit-level=high, prints the
 * audit's report and exits with its status. They never reach the advisory service.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { auditStub, RECORDINGS, recording } from "../../helpers/audit-stub.ts";
import { exec, REPO_ROOT } from "../../helpers/cli.ts";
import { childEnv, withPath } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

async function audit(lockfile: string, replay: string) {
  const stub = auditStub(replay);
  const res = await exec({
    cmd: "bash",
    args: [join(REPO_ROOT, "scripts/audit.sh"), lockfile],
    purpose: "test: audit a fixture lockfile",
    // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires, so it does not decide the result.
    timeoutMs: 30_000,
    env: childEnv(tempDir(), { PATH: withPath(stub.bin) }),
  });
  const args = join(stub.seen, "args");
  return {
    code: res.exitCode,
    output: `${res.stdout}\n${res.stderr}`,
    args: existsSync(args) ? readFileSync(args, "utf8") : null,
    seenLock: join(stub.seen, "seen.lock"),
  };
}

const CLEAN = join(RECORDINGS, "clean");
const VULNERABLE = join(RECORDINGS, "vulnerable");

describe("scripts/audit.sh", () => {
  test("a clean lockfile: bun audit runs at --audit-level=high on a copy of it, and exit 0 passes through", async () => {
    const lock = join(CLEAN, "bun.lock");
    const r = await audit(lock, CLEAN);
    expect(r.args).toBe("audit\n--audit-level=high\n--ignore=GHSA-fc5q-39xc-vjpf\n");
    expect(readFileSync(r.seenLock, "utf8")).toBe(readFileSync(lock, "utf8"));
    expect(r.output).toContain("No vulnerabilities found");
    expect(r.code).toBe(0);
  });

  test("a lockfile with a high-severity advisory exits non-zero and prints the report, naming package and advisory", async () => {
    const lock = join(VULNERABLE, "bun.lock");
    const r = await audit(lock, VULNERABLE);
    expect(readFileSync(r.seenLock, "utf8")).toBe(readFileSync(lock, "utf8"));
    expect(r.code).toBe(1);
    expect(r.output).toContain("minimist@1.2.0");
    expect(r.output).toContain("GHSA-xvch-5gv4-984h");
  });

  test("any other audit status passes through unchanged", async () => {
    const r = await audit(join(CLEAN, "bun.lock"), recording("audit: service unavailable\n", 3));
    expect({ code: r.code, said: r.output.includes("service unavailable") }).toEqual({
      code: 3,
      said: true,
    });
  });

  test("a missing lockfile is its own error, not an audit result: bun audit never runs", async () => {
    const r = await audit(join(RECORDINGS, "absent/bun.lock"), CLEAN);
    expect(r.code).toBe(2);
    expect(r.output).toContain("lockfile not found");
    expect(r.args).toBeNull();
  });
});
