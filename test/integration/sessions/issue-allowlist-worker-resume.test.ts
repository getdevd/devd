/** A worker's public resume asks headquarters, which applies the project's issue allowlist. */
import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RESUME_POLICY_PROBE } from "../../../src/cli/hq-ops.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { engineerRepo, ID1 } from "../../helpers/engineer-repo.ts";
import { HQ_SSH, HqWorld, SID } from "../../helpers/hq-world.ts";

const scoped = {
  repo: "/unused",
  spec: {
    evidence: {
      sandbox: {
        origin: "https://evidence.example.org",
        credential_file: "/unused/reader.json",
        access_identity: "reader",
      },
    },
  },
};

/** A stopped worker Engineer of A-1 whose headquarters lists `list` for project p1. */
async function worker(list: string[] | undefined, central = false) {
  const t = await engineerRepo();
  await t.spawn("A-1");
  await t.runner.drain();
  expect((await t.cli(["stop", "eng:A-1"])).code).toBe(0);
  t.db((s) =>
    s.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "owner",
      to: "eng:A-1",
      text: "Stop work until approved",
    }),
  );
  const path = join(t.repo.home, ".devd", "config.json");
  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), hq: HQ_SSH }));
  const hq = new HqWorld(new FakeClock(t.clock.now()));
  hq.workerKey = true;
  t.machine.transport = hq;
  const hqPath = join(hq.home, ".devd", "config.json");
  const project = { repo: t.repo.dir, ...(list === undefined ? {} : { issue_allowlist: list }) };
  writeFileSync(
    hqPath,
    JSON.stringify({
      ...JSON.parse(readFileSync(hqPath, "utf8")),
      projects: central ? { p1: project, other: scoped } : { p1: project },
    }),
  );
  hq.store((store) => store.deleteSession(SID));
  const row = t.db((s) => s.getSession(ID1));
  if (row === null) throw new Error("missing stopped session");
  // A matching central row: headquarters answers confirmed for a listed card.
  if (central)
    hq.store((store) =>
      store.insertSession({
        session_id: row.session_id,
        name: row.name,
        role: "engineer",
        project: "p1",
        card_id: "A-1",
        machine: "w1",
        runtime: row.runtime,
        handle: row.handle,
        cwd: row.cwd,
        status: "gone",
        started_at: row.started_at,
      }),
    );
  const policies = () =>
    hq.calls.flatMap((call, i) =>
      call.argv.some((arg) => arg.startsWith(`${RESUME_POLICY_PROBE}=`))
        ? [JSON.parse(hq.replies[i] ?? "").value.worker_resume_policy]
        : [],
    );
  return { t, policies };
}

const resume = (t: Awaited<ReturnType<typeof worker>>["t"], extra: string[] = []) =>
  t.cli(["resume", "eng:A-1", "--message", "continue", ...extra]);
const OVERRIDE = ["--override", "--reason", "owner decision"];

test("a listed card resumes through headquarters, and so does a project with no list", async () => {
  for (const central of [false, true]) {
    for (const list of [["A-1"], undefined]) {
      const w = await worker(list, central);
      expect((await resume(w.t)).code).toBe(0);
      expect(w.t.runner.resumes).toHaveLength(1);
      expect(w.policies()).toEqual([central ? "confirmed" : "local"]);
    }
  }
});

test("an unlisted card, or an empty list, is refused with one answer per attempt and no runner resume", async () => {
  for (const central of [false, true]) {
    for (const list of [["A-2"], []]) {
      const w = await worker(list, central);
      for (const extra of [[], OVERRIDE]) expect((await resume(w.t, extra)).code).not.toBe(0);
      expect(w.t.runner.resumes).toEqual([]);
      expect(w.t.db((s) => s.getSession(ID1))?.status).toBe("gone");
      expect(w.policies()).toEqual(["refused", "refused"]);
    }
  }
});
