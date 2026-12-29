import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { codexRelayCommand } from "../../../src/cli/codex-relay.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { ran } from "../../helpers/fake-transport.ts";
import { depsFor, HQ_SSH, homeWith, SESSION_ENV, SID } from "../../helpers/hq-world.ts";
import { realClock } from "../../helpers/race.ts";

const report = ["pmv", "report-stdin", "--card", "MOX-1"];

test.skipIf(process.platform !== "linux")(
  "a network-disabled Codex verifier forwards only its own authenticated verdict",
  async () => {
    const home = homeWith({ hq: HQ_SSH });
    const locks = join(home, ".devd", "locks");
    const staging = join(home, "staging");
    const bin = join(home, "bin");
    for (const dir of [locks, staging, bin]) mkdirSync(dir);
    writeFileSync(
      join(locks, `codex-staging-${SID}.json`),
      JSON.stringify({
        worktree: home,
        directory: staging,
        branch: "devd/MOX-1",
        head: "a".repeat(40),
      }),
    );
    const opened = Store.open(join(home, ".devd", "devd.db"), realClock);
    if (!opened.ok) throw new Error(opened.error.kind);
    try {
      opened.value.insertSession({
        session_id: SID,
        name: "eng:MOX-1",
        role: "engineer",
        card_id: "MOX-1",
        project: "devd",
        machine: "hq",
        runtime: "codex",
        handle: SID,
        cwd: home,
        status: "running",
        started_at: realClock.now(),
        secret_hash: hashSessionSecret(SESSION_ENV.DEVD_SESSION_SECRET),
        launch_runner: "codex",
        verifier: true,
      });
    } finally {
      opened.value.close();
    }
    const client = import.meta.resolve("../../../src/sessions/codex/relay-client.ts");
    const clock = import.meta.resolve("../../helpers/race.ts");
    const result = join(home, "result.json");
    const fixture = join(home, "codex-fixture.ts");
    writeFileSync(
      fixture,
      `import {writeFileSync} from "node:fs";
import {relayCall} from ${JSON.stringify(client)};
import {realClock} from ${JSON.stringify(clock)};
const call = relayCall(process.env.DEVD_CODEX_RELAY_DIRECTORY, realClock);
const opts = { timeoutMs: 1500, stdin: "{}" };
const replies = await Promise.all([
  call(${JSON.stringify(report)}, opts),
  call(["pmv", "report-stdin", "--card", "MOX-2"], opts),
  call(["hq", "codex-publish", "MOX-1"], opts),
]);
writeFileSync(${JSON.stringify(result)}, JSON.stringify(replies.map(r => r.ok)));
`,
    );
    const processRunner = import.meta.resolve("../../../src/core/run.ts");
    const logging = import.meta.resolve("../../../src/core/log.ts");
    writeFileSync(
      join(bin, "codex"),
      `#!${process.execPath}
import {run} from ${JSON.stringify(processRunner)};
import {MemoryLogger} from ${JSON.stringify(logging)};
import {realClock} from ${JSON.stringify(clock)};
// The supervisor stays alive to reap the fixture after killing its process group.
const result = await run(
  {cmd: process.execPath, args: [${JSON.stringify(fixture)}], purpose: "relay test fixture", timeoutMs: 3000},
  {clock: realClock, logger: new MemoryLogger(realClock)},
);
if (result.ok && result.value.stderr) process.stderr.write(result.value.stderr);
process.exit(result.ok ? result.value.exitCode ?? 1 : 1);
`,
      { mode: 0o755 },
    );
    const calls: string[][] = [];
    const deps = depsFor(
      {
        home,
        cwd: home,
        clock: new FakeClock(0),
        env: {
          ...SESSION_ENV,
          PATH: `${bin}:/usr/bin:/bin`,
          DEVD_CODEX_VERIFIER: "1",
        },
        transport: {
          async exec(_machine, args) {
            calls.push(args.slice(-4));
            return ran(0, "PASS\n");
          },
        },
      },
      () => {},
      () => {},
    );
    expect(await codexRelayCommand([], { ...deps, clock: realClock })).toBe(0);
    expect(JSON.parse(readFileSync(result, "utf8"))).toEqual([true, false, false]);
    expect(calls).toEqual([report]);
  },
);
