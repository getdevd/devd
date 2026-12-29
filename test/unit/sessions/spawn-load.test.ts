/** A spawn reads each worker's load from its `live` reply and places by it. */
import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { Transport } from "../../../src/remote/transport.ts";
import { type SpawnDeps, spawnSession } from "../../../src/sessions/spawn.ts";
import { ran } from "../../helpers/fake-transport.ts";
import { fakeWorker, startedReply } from "../../helpers/fake-worker.ts";
import { TEST_VERSION } from "../../helpers/preflight.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ssh = { host: "h", user: "u", key: "/k" };

async function placeWith(w1Load1: number) {
  const clock = new FakeClock(5_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const transport: Transport = { exec: async () => ran(0, TEST_VERSION) };
  const base = fakeWorker([(req) => startedReply({ session_id: req.attempt, name: "eng:A-9" })]);
  const worker = {
    ...base,
    live: async (alias: string) =>
      ok<{
        result: "ok";
        sessions: never[];
        foreign: never[];
        load1: number;
        cores: number;
      }>({
        result: "ok",
        sessions: [],
        foreign: [],
        load1: alias === "w1" ? w1Load1 : 1,
        cores: 8,
      }),
  };
  const deps: SpawnDeps = {
    store,
    runner: new StubRunner(),
    clock,
    logger: new MemoryLogger(clock),
    lockDir: tempDir(),
    rolesDir: tempDir(),
    machines: {
      hq: { slots: 4, engineers: false },
      w1: { slots: 2, ssh, repos: { p1: ["/c1"] } },
      w2: { slots: 2, ssh, repos: { p1: ["/c2"] } },
    },
    transport,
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
  return { starts: base.starts.map((s) => s.alias), events: store.eventsOfKind("spawn.placed") };
}

test("a worker above its core count is skipped, and the event names it", async () => {
  const { starts, events } = await placeWith(12);
  expect(starts).toEqual(["w2"]);
  expect(events.at(-1)?.data).toMatchObject({
    machine: "w2",
    skipped_for_load: [{ machine: "w1", load1: 12, cores: 8 }],
  });
});

test("a worker at its core count is used, and the event has no skip entry", async () => {
  const { starts, events } = await placeWith(8);
  expect(starts).toEqual(["w1"]);
  expect(events.at(-1)?.data.skipped_for_load).toBeUndefined();
});
