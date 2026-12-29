import { CardId, LinearId } from "../../src/core/ids.ts";
import type { ExitReason } from "../../src/core/store.ts";
import { C1, C2, C3, world } from "./verify-landed-world.ts";

const TEXT =
  "## Acceptance criteria\n\nC1 | kind: unit | assert: Local.\nC2 | kind: post-deploy | actor: verifier | host: hq | output: /var/proofs/out.txt | assert: Live on HQ.\n";
const MIN = 60_000;

/** The commits of the landings, in the order the rig lands its cards. */
const COMMITS = [C1, C2, C3];

/**
 * A world whose installed version is `version` and whose tag holds the commits of `tags`.
 * A card lands with one verifier criterion; the first card lands first.
 */
export function releaseRig(version: string, tags: readonly string[] = COMMITS) {
  const w = world(null, { name: "hq", installed: true }, undefined, undefined, {
    version,
    inTag: async (_repo, _v, commits) => commits.filter((c) => tags.includes(c)),
  });
  const repo = Object.values(w.ctx.config.projects ?? {})[0]?.repo ?? "";
  const land = (id: string, commit: string) => {
    w.store.saveCardText({
      card_id: LinearId.parse(id),
      connection: "c",
      title: "T",
      description: TEXT,
      saved_at: 1,
    });
    const session = crypto.randomUUID();
    w.store.insertSession({
      session_id: session,
      name: `eng:${id}`,
      role: "engineer",
      card_id: id,
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: session,
      cwd: "/r",
      status: "gone",
      started_at: 1_000,
    });
    const card = CardId.parse(id);
    w.store.recordMerge({ card_id: card, repo, merge_time: 1, card_class: "1-3" });
    w.clock.advance(MIN);
    w.store.appendEvent("card.landed", { card: id, connection: "c", seq: 1, commit, repos: [] });
    w.store.recordLanding(card, commit);
  };
  /** A verify.ended row of a run of `card` that was stopped by the operator. */
  const ended = (card: string, commit: string, n: number) =>
    w.store.appendEvent("verify.ended", {
      card,
      commit,
      seq: 1,
      session: `old-${card}-${n}`,
      run_start: n,
      seconds: 5,
      exit_reason: "stopped",
      stop_actor: "operator",
    });
  const batches = () => w.store.eventsOfKind("verify.batch");
  const skips = () => w.store.eventsOfKind("verify.plan-skip");
  const prompt = (argv: readonly string[] | undefined) =>
    argv?.[argv.indexOf("--prompt") + 1] ?? "";
  const cardsOf = (e: { data: Record<string, unknown> } | undefined): string[] =>
    (Array.isArray(e?.data.cards) ? e.data.cards : []).map((c: { card: string }) => c.card);
  /** Ends every running verifier session: its run is over and no verdict came. */
  const endSessions = (reason: ExitReason | null = "idle") => {
    for (const r of w.store.runningSessions().filter((s) => s.verifier === true)) {
      w.runner.status_.set(r.session_id, "stopped");
      w.store.recordSessionExit(r.session_id, reason);
      w.clock.advance(MIN);
    }
  };
  return { w, land, ended, batches, skips, prompt, cardsOf, endSessions };
}
