import { describe, expect, test } from "bun:test";

const clone =
  'type=SYSCALL msg=audit(1700000000.500:77): arch=c000003e syscall=56 success=yes exit=4321 a0=0 ppid=100 pid=200 auid=1 uid=1003 euid=1003 comm="bash" exe="/usr/bin/bash" key="devd-egress"';
const failed = clone.replace("success=yes exit=4321", "success=no exit=-12");
const exec =
  'type=SYSCALL msg=audit(1700000000.600:78): arch=c000003e syscall=59 success=yes exit=0 ppid=200 pid=4321 uid=1003 euid=1003 comm="curl" exe="/usr/bin/curl" key="devd-egress"';

describe("process creation records of the audit log", () => {
  test("a clone is the child with its caller as parent, and an exec is the process itself", async () => {
    const mod = await import("../../../scripts/e2e/egress/audit.ts").catch(() => null);
    expect(mod?.parseExecs).toBeDefined();
    if (mod === null) throw new Error("audit.ts is missing");
    expect(mod.parseExecs(`${clone}\n${exec}\n`)).toEqual([
      { t: 1700000000500, pid: 4321, ppid: 200, exe: "/usr/bin/bash" },
      { t: 1700000000600, pid: 4321, ppid: 200, exe: "/usr/bin/curl" },
    ]);
  });

  test("a failed clone makes no process", async () => {
    const mod = await import("../../../scripts/e2e/egress/audit.ts").catch(() => null);
    expect(mod?.parseExecs).toBeDefined();
    if (mod === null) throw new Error("audit.ts is missing");
    expect(mod.parseExecs(`${failed}\n${clone}`)).toEqual([
      { t: 1700000000500, pid: 4321, ppid: 200, exe: "/usr/bin/bash" },
    ]);
  });
});
