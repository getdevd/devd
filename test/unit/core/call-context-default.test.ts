import { expect, test } from "bun:test";
import * as callContext from "../../../src/core/call-context.ts";

const { inCallContext } = callContext;
// On the code before the change this export is absent: the call then runs with no context, and the
// assertions fail instead of the import.
const inCliContext: typeof callContext.inCliContext =
  callContext.inCliContext ?? ((_command, body) => body());

import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok } from "../../../src/core/result.ts";
import { localTransport, type SshDeps, sshTransport } from "../../../src/remote/transport.ts";
import { TickCalls } from "../../../src/tick/calls.ts";

const clock = new FakeClock();

// A program that does not exist: the run path logs its process record at once when the spawn
// fails, so no child starts and nothing can hang.
const NONE = "/nonexistent/call-context-test";
// hygiene-allow real-deadline: no child starts; the deadline is never reached.
const RUN = { timeoutMs: 2000 };

async function stepsOf(body: (t: ReturnType<typeof localTransport>) => Promise<unknown>) {
  const logger = new MemoryLogger(clock);
  await body(localTransport({ clock, logger }));
  return logger.lines.flatMap((l) => (l.kind === "process" ? [l.step ?? null] : []));
}

test("a call in a CLI command with no context gets the step cli:<command>", async () => {
  const steps = await stepsOf((t) => inCliContext("status", () => t.exec("m", [NONE], RUN)));
  expect(steps).toEqual(["cli:status"]);
});

test("a tick wrapper step wins over the CLI default", async () => {
  const calls = new TickCalls(clock);
  const steps = await stepsOf((t) =>
    inCliContext("tick", () => calls.call("resumeCleared", () => t.exec("m", [NONE], RUN))),
  );
  expect(steps).toEqual(["resumeCleared"]);
});

test("a step set before the command default stays", async () => {
  const steps = await stepsOf((t) =>
    inCallContext({ step: "snapshot" }, () => inCliContext("poll", () => t.exec("m", [NONE], RUN))),
  );
  expect(steps).toEqual(["snapshot"]);
});

test("a worker process keeps the step in its environment, and with none gets cli:worker", async () => {
  const given = await stepsOf((t) =>
    inCliContext("worker", () => t.exec("m", [NONE], RUN), {
      DEVD_CALL_STEP: "snapshot",
    }),
  );
  const none = await stepsOf((t) => inCliContext("worker", () => t.exec("m", [NONE], RUN), {}));
  expect(given).toEqual(["snapshot"]);
  expect(none).toEqual(["cli:worker"]);
});

test("the ssh command sets the step of the calling context for the remote process", async () => {
  const cmds: string[] = [];
  const exec: NonNullable<SshDeps["exec"]> = async (req) => {
    cmds.push(req.args?.at(-1) ?? "");
    return ok({
      exitCode: 0,
      stdout: "",
      stderr: "devd-remote-started\n",
      durationMs: 0,
      pid: 1,
      signal: null,
      timedOut: false,
      truncated: false,
    });
  };
  const t = sshTransport({
    clock,
    logger: new MemoryLogger(clock),
    machines: () => ({ vm1: { ssh: { host: "vm1.net", user: "dev", key: "/k" } } }),
    home: "/devd/home",
    exec,
  });
  await t.exec("vm1", ["devd", "worker", "status"], { timeoutMs: 400 });
  await inCallContext({ step: "login check" }, () =>
    t.exec("vm1", ["devd", "worker", "status"], { timeoutMs: 400 }),
  );
  expect(cmds[0]).not.toContain("DEVD_CALL_STEP");
  expect(cmds[1]).toContain("DEVD_CALL_STEP='login check' 'devd' 'worker' 'status'");
});

test("a label-only tick call nested under cli:poll uses its call label", async () => {
  const calls = new TickCalls(clock);
  const steps = await stepsOf((t) =>
    inCliContext("poll", () =>
      calls.call("diskUse", () => t.exec("m", [NONE], { timeoutMs: 400 })),
    ),
  );
  expect(steps).toEqual(["diskUse"]);
});
