#!/usr/bin/env bun
import { join } from "node:path";
import { systemClock } from "../core/clock.ts";
import { type Config, devdHome, loadConfig } from "../core/config.ts";
import { JsonlFileLogger, type Logger } from "../core/log.ts";
import { DEFAULT_PROBE_MINUTES, NO_HOLDS, type ProviderHolds } from "../core/provider-hold.ts";
import { Store } from "../core/store.ts";
import { liveStoreRefusal } from "../core/store-guard.ts";
import { engineerTools } from "../eval/engineer-tools.ts";
import { tlTools } from "../eval/tl-tools.ts";
import { codexReviewer } from "../gates/review/codex.ts";
import { googleToken } from "../gates/review/google-token.ts";
import { heldOnce, heldReviewerFactory, storeHolds } from "../gates/review/held.ts";
import { openrouterReviewerWith, vertexReviewerWith } from "../gates/review/provider.ts";
import { selectReviewer } from "../gates/review/select.ts";
import { claudeReviewer } from "../sessions/claude/reviewer.ts";
import { hostSlotPorts } from "../sessions/claude/slot-ports.ts";
import { runnerForPlatform } from "../sessions/macos/runner.ts";
import { setPollEnvLogger } from "../trackers/key.ts";
import { lazyEvents } from "../trackers/scope.ts";
import { realCliDeps } from "./deps.ts";
import { realAfterDeps, runWithHqWait } from "./hq-ahead.ts";
import { detachRecovery } from "./message-delivery.ts";
import { main } from "./router.ts";
import { EXIT_WORKER_KEY_REFUSED, workerKeyArgvRefusal } from "./worker-key-gate.ts";

/** The session runner and slot probes the entry point wires in; the platform picks the runner. */
export function runtimeWiring(platform: NodeJS.Platform, holds?: ProviderHolds) {
  const runner = runnerForPlatform(platform);
  return {
    // A one-shot call of a held provider starts no process, and a limit it meets is stored.
    runner:
      holds === undefined
        ? runner
        : (((deps) => {
            const made = runner(deps);
            return { ...made, once: heldOnce("claude", made, holds).once };
          }) satisfies typeof runner),
    slotPorts: (logger: Logger) => hostSlotPorts({ clock: systemClock, logger, env: process.env }),
  };
}

/** The platform the session runner is built for; `DEVD_SESSION_PLATFORM` forces it for a real-run check. */
function sessionPlatform(env: Readonly<Record<string, string | undefined>>): NodeJS.Platform {
  return env.DEVD_SESSION_PLATFORM === "darwin" ? "darwin" : process.platform;
}

async function run(): Promise<void> {
  // First of all: no code of the binary runs for a worker-key call that may not run here.
  const argvRefusal = workerKeyArgvRefusal(Bun.argv.slice(2), process.env);
  if (argvRefusal !== null) {
    process.stderr.write(argvRefusal);
    process.exitCode = EXIT_WORKER_KEY_REFUSED;
    return;
  }
  if (await offlineToolBridge()) return;
  const home = devdHome(process.env);
  const config = loadConfig(join(home, "config.json"));
  // Offline role and review evaluations never open the devd store.
  const refusal =
    Bun.argv[2] === "eval" &&
    [
      "answerer-replay",
      "engineer",
      "engineer-suite",
      "tl",
      "tl-suite",
      "em",
      "em-suite",
      "review",
      "review-gate",
      "review-plant",
    ].includes(Bun.argv[3] ?? "")
      ? null
      : liveStoreRefusal({
          execPath: process.execPath,
          env: process.env,
          dbPath: (config.ok ? config.value.db_path : undefined) ?? join(home, "devd.db"),
        });
  if (refusal !== null) {
    process.stderr.write(refusal);
    process.exitCode = 1;
    return;
  }
  const cfg: Partial<Config> = config.ok ? config.value : {};
  // One store connection for the hold and the event sink, opened at the first use.
  let opened: Store | null | undefined;
  const openStore = (): Store | null => {
    if (opened === undefined) {
      const r = Store.openIn(home, config.ok ? config.value : undefined, systemClock);
      opened = r.ok ? r.value : null;
    }
    return opened;
  };
  // The evaluation commands are developer tools: they neither feed nor obey a hold.
  const holds =
    Bun.argv[2] === "eval"
      ? NO_HOLDS
      : storeHolds({
          store: openStore,
          clock: systemClock,
          hq: cfg.hq !== undefined,
          probeMinutes: cfg.tick?.limit_probe_minutes ?? DEFAULT_PROBE_MINUTES,
        });
  const rawByTool = selectReviewer({
    claude: claudeReviewer,
    codex: codexReviewer,
    vertex: vertexReviewerWith({
      fetch,
      project: cfg.vertex_project,
      region: cfg.vertex_region,
      token: googleToken(fetch, process.env),
    }),
    openrouter: openrouterReviewerWith({ fetch, keyVar: cfg.openrouter_key_var, env: process.env }),
  });
  const byTool = heldReviewerFactory(rawByTool, holds);
  const logger = new JsonlFileLogger(
    (config.ok ? config.value.log_path : undefined) ?? join(home, "devd.log"),
    systemClock,
    { warnOnce: true },
  );
  setPollEnvLogger(logger);
  const deps = {
    ...realCliDeps(fetch, runtimeWiring(sessionPlatform(process.env), holds), systemClock, {
      logger,
      events: lazyEvents(openStore),
    }),
    ...(process.env.DEVD_SESSION_PLATFORM === undefined
      ? {}
      : { platform: process.env.DEVD_SESSION_PLATFORM }),
    detachRecovery,
    reviewer: byTool,
    judge: byTool,
    holds,
    probeReviewer: rawByTool,
  };
  const argv = Bun.argv.slice(2);
  // A command that met a newer HQ waits for this machine's devd to update, then runs again.
  process.exitCode = await runWithHqWait(
    argv,
    deps.hqAhead,
    () => main(argv, deps),
    () => realAfterDeps(systemClock, process.env, process.cwd(), deps.err, process.execPath),
  );
}

async function offlineToolBridge(): Promise<boolean> {
  if (Bun.argv[2] !== "eval") return false;
  if (Bun.argv[3] === "engineer-tools") {
    const at = Number(Bun.argv[6]);
    const deadline = Number.isFinite(at) ? at : undefined;
    await engineerTools(Bun.argv[4] ?? "", Bun.argv[5] ?? "", systemClock, deadline);
    return true;
  }
  if (Bun.argv[3] === "tl-tools") {
    await tlTools(Bun.argv[4] ?? "", Bun.argv[5] ?? "", Bun.argv[6]);
    return true;
  }
  return false;
}

if (import.meta.main) await run();
