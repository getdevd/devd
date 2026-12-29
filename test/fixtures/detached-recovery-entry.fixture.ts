import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../src/cli/deps.ts";
import { detachRecovery, recoverMessageCommand } from "../../src/cli/message-delivery.ts";
// hygiene-allow real-clock: bounded polling observes a separate real process.
import { FakeClock, systemClock } from "../../src/core/clock.ts";
import { acquireLock } from "../../src/core/locks.ts";
import { ok } from "../../src/core/result.ts";
import { Store } from "../../src/core/store.ts";
import { storedVerifyResults } from "../../src/gates/review/verify-results.ts";
import { recoverFor } from "../../src/sessions/lifecycle.ts";
import { FakeTracker, fakeFactory } from "../helpers/fake-tracker.ts";
import { boxOf, EMPTY } from "../helpers/pane-fixtures.ts";

// hygiene-allow machine-env: HOME is the disposable child environment supplied by the test.
const home = process.env.HOME;
if (home === undefined) throw new Error("missing HOME");
const args = Bun.argv.slice(2);
const unexpected = async (): Promise<never> => {
  throw new Error("unexpected runner call");
};
if (args[0] === "hold-lock") {
  const locked = await acquireLock(
    join(home, ".devd", "locks", "spawn.lock"),
    { timeoutMs: 1000 },
    { clock: systemClock },
  );
  if (!locked.ok) throw new Error("lock failed");
  writeFileSync(join(home, "lock-ready"), "ready");
  while (!existsSync(join(home, "unlock"))) await systemClock.sleep(20);
  locked.value.release();
} else if (args[0] !== "tell-recover") {
  detachRecovery(Number(args[0]), args[1] ?? "em", process.env, systemClock);
} else {
  let prompt = "";
  const tracker = new FakeTracker([{ id: "s-progress", name: "In Progress", type: "started" }]);
  tracker.put("A-1", "In Progress", "Fresh tracker title", "Fresh tracker description");
  const { factory, built } = fakeFactory({ one: tracker });
  const deps: CliDeps = {
    clock: new FakeClock(1000),
    env: process.env,
    cwd: home,
    out: () => {},
    err: (text) => writeFileSync(join(home, "child-stderr.txt"), text),
    which: () => null,
    tracker: factory,
    reviewer: () => {
      throw new Error("unexpected reviewer");
    },
    codeHost: () => {
      throw new Error("unexpected code host");
    },
    verifyResults: storedVerifyResults,
    runner: () => ({
      start: unexpected,
      usage: unexpected,
      buckets: unexpected,
      idle: unexpected,
      machineSessions: unexpected,
      outsideWork: unexpected,
      detach: unexpected,
      once: unexpected,
      resume: async (_session, spec) => {
        const opened = Store.open(join(home, ".devd", "devd.db"), new FakeClock(1000));
        if (!opened.ok) throw new Error(opened.error.kind);
        const saved = opened.value.getCardText("A-1", "one");
        opened.value.close();
        writeFileSync(
          join(home, "resume.json"),
          JSON.stringify({
            address: "eng:A-1",
            title: saved?.title ?? null,
            description: saved?.description ?? null,
            prompt: spec.firstMessage,
            usedExpectedKey: built.some((item) => item.apiKey === "sentinel-tracker-key"),
            argv: Bun.argv.slice(2),
            identityPresent:
              process.env.DEVD_SESSION_SECRET !== undefined ||
              process.env.DEVD_SESSION_ID !== undefined,
            otherCredentialPresent: process.env.ANTHROPIC_API_KEY !== undefined,
          }),
        );
        return ok(undefined);
      },
      stop: unexpected,
      status: unexpected,
      activity: async () => ok({ quiet_s: 0, tool_running: false }),
      pane: async () => ok(prompt === "" ? EMPTY : boxOf(prompt)),
      sendKeys: async (_ref, keys) => {
        if (typeof keys !== "string") {
          prompt = keys.text;
          writeFileSync(join(home, "push-started"), prompt);
        } else if (keys === "Enter") {
          prompt = "";
          writeFileSync(join(home, "push-finished"), "done");
        }
        return ok(undefined);
      },
    }),
    git: () => async () => ok({ exitCode: 0, stdout: "", stderr: "" }),
    readStdin: async () => "",
    recoverFor: async (address, life, env) => {
      if (address === "eng:A-1" && process.env.TRACKER_API_KEY !== undefined) {
        const warnings = await recoverFor(address, life, env);
        writeFileSync(
          join(home, "recovery-result.json"),
          JSON.stringify({ warnings, trackerCalls: tracker.calls }),
        );
        return warnings;
      }
      if (existsSync(join(home, "expect-push"))) {
        const step = existsSync(join(home, "push-finished"))
          ? "push-before-recovery"
          : "recovery-before-push";
        writeFileSync(join(home, step), "observed");
      }
      if (existsSync(join(home, "fail-recovery"))) throw new Error("synthetic-sensitive-error");
      // hygiene-allow real-clock: bounded polling observes a separate real process.
      const deadline = systemClock.now() + 10_000;
      // hygiene-allow real-clock: bounded polling observes a separate real process.
      while (existsSync(join(home, "hold")) && systemClock.now() < deadline)
        // hygiene-allow real-clock: bounded polling observes a separate real process.
        await systemClock.sleep(10);
      writeFileSync(
        join(home, "recovered.json"),
        JSON.stringify({
          address,
          execPath: process.execPath,
          // hygiene-allow machine-env: HOME is the disposable child environment supplied by the test.
          home: process.env.HOME,
          identityPresent:
            process.env.DEVD_SESSION_SECRET !== undefined ||
            process.env.DEVD_SESSION_ID !== undefined,
          credentialPresent: process.env.ANTHROPIC_API_KEY !== undefined,
          trackerCredentialPresent: process.env.TRACKER_API_KEY !== undefined,
          argv: Bun.argv.slice(2),
          extraPresent: process.env.TEST_UNTRUSTED !== undefined,
        }),
      );
      return [];
    },
  };
  await recoverMessageCommand(args.slice(1), deps);
  writeFileSync(join(home, "child-finished"), "done");
}
