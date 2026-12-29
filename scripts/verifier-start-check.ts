// biome-ignore-all lint/style/noRestrictedImports: a check script starts real processes and git itself.
// biome-ignore-all lint/style/noRestrictedGlobals: a check script reads wall time itself.
// biome-ignore-all lint/plugin: a check script reads wall time itself.
/**
 * Live check: a rehearsal refused for want of a lead starts on a worker once the release that holds
 * this card's commit is installed. It opens the HQ store read-only and changes nothing.
 *
 * usage: bun scripts/verifier-start-check.ts [--card ID]
 *
 * It prints the installed version and the time HQ installed it (the machine.sync record), and the newest rehearsal of the
 * card that was refused with "no live team lead" before that tick and started on a worker within
 * 10 minutes after it. It checks that the session.start record names the tick as the starter, and
 * that no tech lead session of any project was live at the start. The count of "no live team lead" errors of the project from
 * the first tick to the start must be 0. Run within 2 hours of the merge.
 *
 * Exit 0: a qualifying start. Exit 1: evidence is missing or no start qualifies.
 */
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { systemClock } from "../src/core/clock.ts";
import { devdHome, loadConfig } from "../src/core/config.ts";
import { Store } from "../src/core/store.ts";

const WINDOW_MS = 10 * 60_000;
const MERGE_LIMIT_MS = 2 * 3_600_000;
const REFUSAL = "no live team lead";

const argv = process.argv.slice(2);
const cardArg = argv.indexOf("--card");
const card =
  cardArg < 0 ? (process.env.DEVD_CARD ?? "mousom-personal_AGT-1814") : argv[cardArg + 1];
const stamp = (ms: number): string => new Date(ms).toISOString();
const say = (s: string): void => console.log(s);
const fail = (why: string): never => {
  say(`FAIL ${why}`);
  say("RESULT: FAIL");
  process.exit(1);
};

const home = devdHome(process.env);
const config = loadConfig(join(home, "config.json"));
if (!config.ok) fail("the config of the HQ does not load");
const cfg = config.ok ? config.value : fail("no config");
const opened = Store.openReadOnly(cfg.db_path ?? join(home, "devd.db"), systemClock);
if (!opened.ok) fail(`the store does not open read-only: ${opened.error.kind}`);
const store = opened.ok ? opened.value : fail("no store");

const first = store.eventsOfKind("card.landed").find((e) => e.data.card === card);
const landing = first === undefined ? null : { commit: String(first.data.commit), at: first.at };
if (card === undefined || landing === null) fail("the card has no landing in the store");
const landed = landing ?? fail("no landing");
say(`card ${card} landed ${landed.commit} at ${stamp(landed.at)}`);
if (Date.now() - landed.at > MERGE_LIMIT_MS)
  fail("the check ran more than 2 hours after the merge");

// The installed version that holds the commit, and its first tick.
const tagHolds = (version: string): boolean =>
  spawnSync("git", ["merge-base", "--is-ancestor", landed.commit, `v${version}`], {
    cwd: join(import.meta.dir, ".."),
  }).status === 0;
const installs = store
  .eventsOfKind("machine.sync")
  .filter(
    (e) =>
      e.at >= landed.at &&
      (e.data.results as { machine: string; result: string }[]).some(
        (m) => m.machine === "hq" && m.result.startsWith("installed "),
      ),
  );
const install = installs.find(
  (e) => typeof e.data.version === "string" && tagHolds(String(e.data.version)),
);
if (install === undefined) fail("no installed release holds the landed commit");
const version = String(install?.data.version);
say(`installed version ${version} (installed ${stamp(install?.at ?? 0)})`);
const tickAt = install?.at ?? 0;

// The newest rehearsal of any card: refused before the tick, started on a worker after it.
const starts = store
  .eventsOfKind("rehearsal.started")
  .filter((e) => e.at >= tickAt && e.at <= tickAt + WINDOW_MS);
type Found = { card: string; project: string; session: string; machine: string; at: number };
let found: Found | null = null;
for (const s of starts) {
  const rehearsalCard = String(s.data.card);
  const session = String(s.data.session);
  const row = store.getSession(session);
  if (row === null || row.machine === "hq" || row.project === null) continue;
  const refused = store
    .cardEventsOfKind(rehearsalCard, "tick.error")
    .concat(store.cardEventsOfKind(rehearsalCard, "tick.deferral"))
    .filter((e) => e.at < tickAt && String(e.data.error).startsWith(`no rehearsal: ${REFUSAL}`));
  if (refused.length === 0) continue;
  found = { card: rehearsalCard, project: row.project, session, machine: row.machine, at: s.at };
  say(
    `refused ${refused.length} time(s) with "${REFUSAL}", first ${stamp(refused[0]?.at ?? 0)}, last ${stamp(refused.at(-1)?.at ?? 0)}`,
  );
  break;
}
if (found === null)
  fail("no rehearsal refused for want of a lead started on a worker in the window");
const f = found ?? fail("no start");
say(
  `started: card ${f.card} project ${f.project} session ${f.session} machine ${f.machine} at ${stamp(f.at)}`,
);

// The stored session.start record names the tick as the starter.
const startRecord = store.eventsOfKind("session.start").find((e) => e.data.session === f.session);
if (startRecord === undefined) fail(`no session.start record of ${f.session}`);
if (startRecord?.data.by !== "tick")
  fail(`session.start of ${f.session} names "${String(startRecord?.data.by)}", not the tick`);
say(
  `session.start of ${f.session}: by tick${startRecord?.data.rule === undefined ? "" : ` rule ${String(startRecord?.data.rule)}`}`,
);

// Tech lead sessions of any project that were live at the start, by their session records.
const exits = store.eventsOfKind("session.exit");
const live = store.listSessions().filter((row) => {
  if (row.role !== "tl" || row.started_at > f.at) return false;
  const exit = exits.find((e) => e.data.session === row.session_id);
  return exit === undefined || exit.at > f.at;
});
for (const row of live)
  say(`live lead ${row.name} project ${row.project ?? "none"} session ${row.session_id}`);
say(`tech lead sessions live at the start: ${live.length}`);
if (live.length !== 0) fail("a tech lead session was live at the start");

// The tick errors of the refusal from the first tick through the start.
const errors = store
  .eventsOfKind("tick.error")
  .concat(store.eventsOfKind("tick.deferral"))
  .filter(
    (e) =>
      e.data.project === f.project &&
      e.at >= tickAt &&
      e.at <= f.at &&
      String(e.data.error).includes(REFUSAL),
  );
say(
  `"${REFUSAL}" tick errors of ${f.project} from the first tick through the start: ${errors.length}`,
);
if (errors.length !== 0) fail("the refusal still occurred after the first tick");
say("RESULT: PASS");
