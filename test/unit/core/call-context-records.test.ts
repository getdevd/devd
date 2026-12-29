import { expect, test } from "bun:test";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { localTransport } from "../../../src/remote/transport.ts";
import { TickCalls } from "../../../src/tick/calls.ts";

const clock = new FakeClock();
const opts = { timeoutMs: 400 };

function setup() {
  const logger = new MemoryLogger(clock);
  const transport = localTransport({ clock, logger });
  const records = () =>
    logger.lines.flatMap((l) =>
      l.kind === "process"
        ? [
            {
              purpose: l.purpose,
              verb: l.verb ?? null,
              step: l.step ?? null,
              session: l.session ?? null,
            },
          ]
        : [],
    );
  return { transport, records };
}

test("a remote call made in a tick call logs its verb and the step that made it", async () => {
  const { transport, records } = setup();
  const calls = new TickCalls(clock);
  await transport.exec("m1", ["true"], opts);
  await calls.call("resumeCleared", () =>
    transport.exec("m1", ["git", "-C", "/w", "status", "--short"], opts),
  );
  expect(records()).toEqual([
    { purpose: "transport: true on m1", verb: "true", step: null, session: null },
    { purpose: "transport: git on m1", verb: "status", step: "resumeCleared", session: null },
  ]);
});

test("a nested call keeps the step of the call that made it", async () => {
  const { transport, records } = setup();
  const calls = new TickCalls(clock);
  await calls.call("checkSessions", () =>
    calls.call("worker.status m1", () => transport.exec("m1", ["true"], opts)),
  );
  expect(records().map((r) => r.step)).toEqual(["checkSessions"]);
});
