/**
 * A `SETUP` is told once, and a stamp reads the object id of the repo that its check names.
 * The first call after a `SETUP` is refused with its cause; a repair of the run conditions changes
 * no file, so the next call asks for a new rehearsal. The tick limit bounds those requests.
 */
import { expect, test } from "bun:test";
import { join } from "node:path";
import { readCriteria } from "../../../src/core/card-criteria.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** The module under test, loaded here so a base without it fails by assertion. */
async function rehearsal() {
  const mod = await import("../../../src/pmv/rehearsal.ts").catch(() => null);
  expect(mod?.gateRehearsal).toBeDefined();
  if (mod === null) throw new Error("no rehearsal module");
  return mod;
}

const SESSION = "00000000-0000-4000-8000-000000000001";

function store(): Store {
  const dir = tempDir("rehearsal-retry-");
  const opened = Store.open(join(dir, "devd.db"), new FakeClock(1_800_000_000_000));
  if (!opened.ok) throw new Error(opened.error.kind);
  opened.value.insertSession({
    session_id: SESSION,
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p1",
    machine: "hq",
    runtime: "fake",
    handle: "h",
    cwd: dir,
    status: "running",
    started_at: 1_000,
  });
  return opened.value;
}

const input = (checks: { n: number; hash: string; files: Record<string, string> }[]) => ({
  card: "A-1",
  session: SESSION,
  checks,
  commits: [{ repo: null, commit: "c0ffee" }],
  frame: "frame-1",
});

test("a SETUP is told once and the next call with the same stamp asks for a new rehearsal", async () => {
  const { gateRehearsal, newestRequest, recordResult } = await rehearsal();
  const s = store();
  const check = { n: 2, hash: "h1", files: { "scripts/live.sh": "blob-1" } };
  expect(gateRehearsal(s, input([check])).state).toBe("requested");
  const request = newestRequest(s, "A-1");
  if (request === null) throw new Error("no request");
  recordResult(s, request, "report", "s", [
    { n: 2, verdict: "SETUP", evidence: "key unset", cause: "the key is unset", untested: [] },
  ]);
  expect(gateRehearsal(s, input([check])).state).toBe("setup");
  expect(gateRehearsal(s, input([check])).state).toBe("requested");
  expect(s.eventsOfKind("rehearsal.requested")).toHaveLength(2);
});

test("a check of a repo reads the object id of that repo's file", async () => {
  const { stampOf } = await rehearsal();
  const text = `Goal.\n\n## Acceptance criteria\nC1 | kind: post-deploy | actor: verifier | host: hq | repo: web | run: \`bash scripts/live.sh\` | output: /var/proofs/o.txt | assert: Runs.`;
  const read = readCriteria(text);
  if (!read.ok) throw new Error("criteria");
  const ids = (api: string, web: string) => ({
    "api\tscripts/live.sh": api,
    "web\tscripts/live.sh": web,
  });
  const before = stampOf(read.value, 1, ids("a1", "w1"));
  expect(stampOf(read.value, 1, ids("a2", "w1"))?.files).toEqual(before?.files ?? {});
  expect(stampOf(read.value, 1, ids("a1", "w2"))?.files).not.toEqual(before?.files ?? {});
});
