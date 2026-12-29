// biome-ignore-all lint/style/noRestrictedImports: a check script starts real processes and reads the store itself.
// biome-ignore-all lint/style/noRestrictedGlobals: a check script reads its environment itself.
// biome-ignore-all lint/plugin: a check script reads its environment itself.
/**
 * A check of the installed release, after deployment: a verifier of a card outside the devd
 * repository starts at its landed commit. It opens the HQ store read-only and changes nothing.
 * It prints:
 *   - the installed version, and whether its tag holds the head commit of this checkout;
 *   - the time of the first tick of that version;
 *   - one landed card of a project outside devd whose verifier start a tick refused with
 *     "of the installed release" before that time;
 *   - the verifier session that a tick started for the same landing after that time.
 *   bun scripts/other-repo-verifier-check.ts [--home <devd home>] [--devd-project <name>]
 * Exit 0 when all of it is found; exit 1 when a record is missing or no such start exists.
 */
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const argv = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = argv.indexOf(name);
  return i < 0 ? undefined : argv[i + 1];
};
const fail = (why: string): never => {
  console.log(`RESULT: FAIL: ${why}`);
  process.exit(1);
};
const run = (cmd: string, args: string[]) => spawnSync(cmd, args, { encoding: "utf8" });
const iso = (ms: number) => new Date(ms).toISOString();

const here = resolve(import.meta.dir, "..");
const shown = run("devd", ["--version"]);
const version = shown.status === 0 ? (shown.stdout.split("\n")[0] ?? "").trim() : "";
if (version === "") fail("cannot read the installed devd version");
const head = run("git", ["-C", here, "rev-parse", "HEAD"]).stdout.trim();
const tag = run("git", [
  "-C",
  here,
  "rev-parse",
  "--verify",
  "--quiet",
  `refs/tags/v${version}^{commit}`,
]);
if (tag.status !== 0) fail(`no tag v${version} in ${here}`);
const holds = run("git", ["-C", here, "merge-base", "--is-ancestor", head, tag.stdout.trim()]);
console.log(`installed version: ${version}`);
console.log(`tag v${version} holds the head commit ${head.slice(0, 12)}: ${holds.status === 0}`);
if (holds.status !== 0)
  fail("the installed release does not hold the head commit of this checkout");

const home = flag("--home") ?? process.env.DEVD_HOME ?? join(homedir(), ".devd");
const dbPath = join(home, "devd.db");
if (!existsSync(dbPath)) fail(`no store at ${dbPath}`);
const db = new Database(dbPath, { readonly: true });
const devdProject = flag("--devd-project") ?? "devd";

type Row = { id: number; at: number; data: string };
// A tick.run record is written at the end of a pass, so it only shows which version ran. The tick
// starts at the tick.beat before it, and the verifier start of that tick comes after the beat.
const firstRun = db
  .query<Row, [string]>(
    "SELECT id, at, data FROM events WHERE kind = 'tick.run' AND json_extract(data, '$.version') = ? ORDER BY id LIMIT 1",
  )
  .get(version);
if (firstRun === null) fail(`no tick of version ${version} is recorded`);
const beat = db
  .query<Row, [number]>(
    "SELECT id, at, data FROM events WHERE kind = 'tick.beat' AND id < ? ORDER BY id DESC LIMIT 1",
  )
  .get((firstRun as Row).id);
if (beat === null) fail(`the tick of version ${version} has no recorded start`);
const firstAt = (beat as Row).at;
console.log(`first tick of ${version}: ${iso(firstAt)}`);

// A refusal is a tick.error, or a tick.deferral when the same error came again.
const refusals = db
  .query<Row, [number]>(
    "SELECT id, at, data FROM events WHERE kind IN ('tick.error', 'tick.deferral') AND at < ? AND json_extract(data, '$.stage') = 'spawn' AND json_extract(data, '$.error') LIKE '%of the installed release%' ORDER BY id DESC",
  )
  .all(firstAt);
for (const refused of refusals) {
  const d = JSON.parse(refused.data) as { card?: string; project?: string; error?: string };
  if (d.card === undefined || d.project === undefined || d.project === devdProject) continue;
  // The refusal names its landing: "landing <seq or commit>: ...".
  const landing = /landing (\S+):/.exec(d.error ?? "")?.[1];
  if (landing === undefined) continue;
  const starts = db
    .query<Row, [string, number]>(
      "SELECT id, at, data FROM events WHERE kind = 'verify.started' AND json_extract(data, '$.card') = ? AND at > ? ORDER BY id",
    )
    .all(d.card, firstAt);
  const started = starts.find((e) => {
    const v = JSON.parse(e.data) as { commit?: string; seq?: number };
    return (
      typeof v.commit === "string" &&
      v.commit !== "" &&
      (String(v.seq) === landing || v.commit === landing)
    );
  });
  if (started === undefined) continue;
  const s = JSON.parse(started.data) as { session?: string; commit: string };
  const session = db
    .query<{ started_at: number }, [string]>("SELECT started_at FROM sessions WHERE session_id = ?")
    .get(s.session ?? "");
  if (session === null) continue;
  console.log(`refused before ${iso(firstAt)}: ${iso(refused.at)} "of the installed release"`);
  console.log(`card: ${d.card}`);
  console.log(`project: ${d.project}`);
  console.log(`landing: ${landing}; landed commit: ${s.commit}`);
  console.log(`verifier session: ${s.session}`);
  console.log(`start time: ${iso(session.started_at)}`);
  console.log("RESULT: PASS");
  process.exit(0);
}
fail(
  `no landed card of a project outside ${devdProject} was refused with "of the installed release" before ${iso(firstAt)} and started after it`,
);
