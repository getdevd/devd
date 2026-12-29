/** A worker that sets its own issue allowlist needs a valid HQ answer for a public start or resume. */

import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { engineerRepo, ID1 } from "../../helpers/engineer-repo.ts";
import { HQ_SSH, HqWorld, SID } from "../../helpers/hq-world.ts";
import { seedSpecState } from "../../helpers/spec-pass.ts";

/** A worker with a retained stopped session, an HQ that is offline, and a local approval. */
async function offline(list: string[] | undefined, online?: string[], central = false) {
  const t = await engineerRepo();
  await t.spawn("A-1");
  await t.runner.drain();
  expect((await t.cli(["stop", "eng:A-1"])).code).toBe(0);
  const path = join(t.repo.home, ".devd", "config.json");
  const config = JSON.parse(readFileSync(path, "utf8"));
  const projects = Object.fromEntries(
    Object.entries(config.projects ?? {}).map(([name, p]) => [
      name,
      Object.assign({}, p, list === undefined ? {} : { issue_allowlist: list }),
    ]),
  );
  writeFileSync(path, JSON.stringify({ ...config, projects, hq: HQ_SSH }));
  const hq = new HqWorld(new FakeClock(t.clock.now()));
  if (online === undefined)
    hq.failIf = () => ({ kind: "unreachable", detail: "headquarters is offline" });
  else {
    hq.workerKey = true;
    const hqPath = join(hq.home, ".devd", "config.json");
    writeFileSync(
      hqPath,
      JSON.stringify({
        ...JSON.parse(readFileSync(hqPath, "utf8")),
        projects: { p1: { repo: t.repo.dir, issue_allowlist: online } },
      }),
    );
    hq.store((store) => store.deleteSession(SID));
    const row = t.db((s) => s.getSession(ID1));
    if (central && row !== null)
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
  }
  t.machine.transport = hq;
  const text = t.db((s) => s.latestCardText("A-1"));
  if (text === null) throw new Error("missing local review text");
  t.db((s) => {
    s.addSpecReview({
      card_id: "A-1",
      round: s.specReviewsForCard("A-1").length + 1,
      verdict: "PASS",
      reply: "VERDICT: PASS",
      draft_sha256: createHash("sha256").update(text.description).digest("hex"),
      draft: null,
    });
    seedSpecState(s, "A-1", "PASS");
  });
  return t;
}

test("with no local list, an offline HQ keeps the legacy resume and start", async () => {
  const t = await offline(undefined);
  const start = await t.cli(["spawn", "engineer", "--card", "A-2"]);
  expect(start.err).not.toContain("run this Engineer start on headquarters for admission");
  expect((await t.cli(["resume", "eng:A-1", "--message", "continue"])).code).toBe(0);
  expect(t.runner.resumes).toHaveLength(1);
});

test("with a local list and HQ online, HQ's exact answer decides a public resume", async () => {
  const listed = await offline(["A-1"], ["A-1"]);
  expect((await listed.cli(["resume", "eng:A-1", "--message", "continue"])).code).toBe(0);
  expect(listed.runner.resumes).toHaveLength(1);
  const unlisted = await offline(["A-1"], ["A-2"]);
  expect((await unlisted.cli(["resume", "eng:A-1", "--message", "continue"])).code).not.toBe(0);
  expect(unlisted.runner.resumes).toEqual([]);
});

test("a worker's explicit list rejects a card HQ lists, before a matching central row is accepted", async () => {
  for (const central of [false, true]) {
    const t = await offline(["A-2"], ["A-1"], central);
    const res = await t.cli(["resume", "eng:A-1", "--message", "continue"]);
    expect(res.code).not.toBe(0);
    expect(t.runner.resumes).toEqual([]);
    expect(t.db((s) => s.getSession(ID1))?.status).toBe("gone");
  }
});

test("with a local list, an offline HQ refuses a public resume, listed or not, with no runner resume", async () => {
  for (const list of [["A-1"], ["A-2"], []]) {
    const t = await offline(list);
    const res = await t.cli(["resume", "eng:A-1", "--message", "continue"]);
    expect(res.code).not.toBe(0);
    expect(res.err).toContain("run this Engineer resume on headquarters for admission");
    expect(t.runner.resumes).toEqual([]);
  }
});

test("with a local list, an offline HQ refuses a public start and creates no session", async () => {
  for (const list of [["A-1"], []]) {
    const t = await offline(list);
    const before = t.db((s) => s.listSessions().length);
    const res = await t.cli(["spawn", "engineer", "--card", "A-2"]);
    expect(res.code).not.toBe(0);
    expect(res.err).toContain("run this Engineer start on headquarters for admission");
    expect(t.db((s) => s.listSessions().length)).toBe(before);
  }
});
