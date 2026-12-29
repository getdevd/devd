/** The real probe against real stub tools: a hung codex is cut at the limit and reported broken. */
import { expect, test } from "bun:test";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { realProbe } from "../../../src/cli/probe.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { type MachineDeps, toolReport } from "../../../src/sessions/machine.ts";
import { toolFailures } from "../../../src/sessions/preflight.ts";
import { fakeProbe } from "../../helpers/preflight.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** The probe's own 10 s limit, then time to end and reap the stub. */
const BUDGET = 30_000;

function host(stubs: Readonly<Record<string, string>>): MachineDeps {
  const bin = tempDir();
  const home = tempDir();
  writeFileSync(
    join(home, "config.json"),
    JSON.stringify({ reviewers: { default: [{ tool: "codex" }] } }),
  );
  for (const [name, body] of Object.entries(stubs)) {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  }
  const clock = new SupervisedClock(1_800_000_000_000);
  return {
    clock,
    logger: new MemoryLogger(clock),
    env: { PATH: `${bin}:/usr/bin:/bin`, DEVD_HOME: home, HOME: home },
    which: (c, p) => Bun.which(c, { PATH: p }),
    probe: { ...fakeProbe(), toolVersion: realProbe.toolVersion },
  };
}

test(
  "a codex that sleeps past the probe limit is broken and named by toolFailures",
  async () => {
    // hygiene-allow real-deadline: the stub is the hang; the probe kills it at its own 10 s limit
    const machine = host({ codex: "exec sleep 300" });
    const { tools, broken } = await toolReport(machine, false);
    expect(tools.codex).toBe("broken");
    const [failure] = toolFailures(tools, ["codex"], broken);
    expect(failure?.check).toBe("tool:codex");
    expect(failure?.detail).toContain("timed out");
  },
  BUDGET,
);

test(
  "a stub that prints a version is found, one that exits 1 is broken",
  async () => {
    const machine = host({ codex: "echo 'codex-cli 0.159.2'", gh: "exit 1" });
    const { tools } = await toolReport(machine, false);
    expect(tools.codex).toBe("found");
    expect(tools.gh).toBe("broken");
  },
  BUDGET,
);
