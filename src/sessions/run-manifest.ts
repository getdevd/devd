import { renderRecord } from "../core/card-criteria.ts";
import type { Clock } from "../core/clock.ts";
import type { Logger } from "../core/log.ts";
import { run } from "../core/run.ts";
import type { Store } from "../core/store.ts";
import { VERSION } from "../core/version.ts";
import { cardRecords } from "../pmv/pmv.ts";
import { rolePromptParts } from "./roles.ts";
import { type SessionRunner, type SessionTarget, segmentReaderOf } from "./runner.ts";

export type ManifestDeps = {
  readonly store: Store;
  readonly runner: SessionRunner;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly version?: string | undefined;
};

/**
 * Stores the run manifest of an Engineer spawn from the values the spawn sends, with the
 * model of its target. A failure is logged and the spawn goes on: the transaction leaves
 * no partial row.
 */
export async function captureManifest(
  target: Extract<SessionTarget, { role: "engineer" }>,
  message: string,
  cwd: string,
  deps: ManifestDeps,
): Promise<void> {
  const { store, clock, logger } = deps;
  const card = target.card;
  try {
    const text = store.latestCardText(card);
    const head = await run(
      {
        cmd: "git",
        args: ["-C", cwd, "rev-parse", "HEAD"],
        purpose: "spawn: git rev-parse",
        timeoutMs: 10_000,
      },
      { clock, logger },
    );
    const settings = segmentReaderOf(deps.runner)?.segmentSettings(target);
    store.recordRunManifest(
      {
        run_id: crypto.randomUUID(),
        card_id: card,
        card_title: text?.title ?? "",
        card_description: text?.description ?? "",
        acceptance_criteria: cardRecords(store, card)
          .map((c) => `C${c.n} | ${renderRecord(c)}`)
          .join("\n"),
        base_sha: head.ok && head.value.exitCode === 0 ? head.value.stdout.trim() : "",
        model: settings?.model ?? null,
        effort: settings?.effort ?? null,
        first_message: message,
        devd_version: deps.version ?? VERSION,
        created_at: clock.now(),
      },
      rolePromptParts("engineer"),
    );
  } catch (e) {
    logger.log({
      kind: "message",
      level: "warn",
      text: `run manifest of ${card} not stored: ${e instanceof Error ? e.message : String(e)}`,
    });
  }
}
