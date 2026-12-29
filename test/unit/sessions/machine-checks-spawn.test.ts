/** HQ asks each reachable machine for the checks a card names, then places the card where they pass. */
import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { type SpawnDeps, spawnSession } from "../../../src/sessions/spawn.ts";
import { fakeTransport, ran } from "../../helpers/fake-transport.ts";
import { fakeWorker, startedReply } from "../../helpers/fake-worker.ts";
import { TEST_VERSION } from "../../helpers/preflight.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ssh = { host: "h", user: "u", key: "/k" };

test("a card that names a need is placed on the machine whose check passes, with no earlier start there", async () => {
  const clock = new FakeClock(5_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  // A base without machine needs fails here by assertion, not by a TypeError.
  expect(typeof store.addMachineNeed).toBe("function");
  store.addMachineNeed("ocr", "install-ocr", "check-ocr", "all", true);
  store.saveCardText({
    card_id: LinearId.parse("A-9"),
    connection: "c",
    title: "T",
    description: "tools: ocr\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: Works.\n",
    saved_at: 1,
  });
  const runner = new StubRunner();
  runner.start = async () => err({ kind: "start-failed", detail: "no local start expected" });
  const version = (machine: string) => ({
    machine,
    argv: ["devd", "--version"],
    result: ran(0, TEST_VERSION),
  });
  const asked: { alias: string; names: string[] }[] = [];
  const worker = {
    ...fakeWorker([(req) => startedReply({ session_id: req.attempt })]),
    needsCheck: async (alias: string, req: { machine_needs: { name: string }[] }) => {
      asked.push({ alias, names: req.machine_needs.map((n) => n.name) });
      return ok<{ result: "ok"; machine_checks: { name: string; has: boolean }[] }>({
        result: "ok",
        machine_checks: req.machine_needs.map((n) => ({ name: n.name, has: alias === "w4" })),
      });
    },
  };
  const deps: SpawnDeps = {
    store,
    runner,
    clock,
    logger: new MemoryLogger(clock),
    lockDir: tempDir(),
    rolesDir: tempDir(),
    maxEngineers: 4,
    machines: {
      hq: { slots: 4, engineers: false },
      w5: { slots: 2, ssh, repos: { p1: ["/c5"] } },
      w4: { slots: 2, ssh, repos: { p1: ["/c4"] } },
    },
    transport: fakeTransport([version("w5"), version("w4")]),
    version: TEST_VERSION,
    worker,
  };
  const res = await spawnSession(
    {
      target: { role: "engineer", card: LinearId.parse("A-9") },
      prompt: undefined,
      cwd: tempDir(),
      env: {},
      repo: "/hq/repo",
      project: "p1",
    },
    deps,
  );
  expect(res.ok).toBe(true);
  // Only the need the card names is checked, once on each machine; the seeded tools are not.
  expect(asked.map((a) => `${a.alias}:${a.names.join(",")}`).sort()).toEqual(["w4:ocr", "w5:ocr"]);
  expect(worker.starts[0]?.alias).toBe("w4");
  expect(worker.starts[0]?.req.machine_needs?.map((n) => n.name)).toContain("ocr");
  expect(store.machineChecks().map((c) => `${c.machine}:${c.name}:${c.has}`)).toEqual([
    "w4:ocr:true",
    "w5:ocr:false",
  ]);
  // The sudo need that w5 lacks goes to the EM once.
  expect(store.messagesOf(["em"])).toHaveLength(1);
});
