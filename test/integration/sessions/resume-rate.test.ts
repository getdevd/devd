import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { ExitReason, type NewSession } from "../../../src/core/store.ts";
import { engineerRepo } from "../../helpers/engineer-repo.ts";

type T = Awaited<ReturnType<typeof engineerRepo>>;

const MIN = 60_000;

const session = (t: T, over: Partial<NewSession>): NewSession => ({
  session_id: "tl1",
  name: "tl:px",
  role: "tl",
  card_id: null,
  project: "px",
  machine: "hq",
  runtime: "fake",
  handle: "tl1",
  cwd: t.repo.dir,
  status: "running",
  started_at: 1,
  ...over,
});

/** A TL that is gone with a pending message; each call makes it need a resume again. */
let stranded = 0;
const strand = (t: T, id = "tl1", name = "tl:px") => {
  t.runner.kill(id);
  const text = `carry on ${++stranded}`;
  t.db((s) => s.addMessage({ kind: "owner-line", type: "message", from: "owner", to: name, text }));
};

const setup = async (rate?: { min_gap_minutes: number; per_hour: number }) => {
  const t = await engineerRepo();
  if (rate !== undefined) {
    const path = join(t.repo.home, ".devd", "config.json");
    const cfg = JSON.parse(await Bun.file(path).text());
    cfg.sessions = { tl: { resume_rate: rate } };
    await Bun.write(path, JSON.stringify(cfg));
  }
  t.db((s) => {
    s.insertSession(session(t, {}));
    s.recordSessionExit("tl1", ExitReason.parse("wall-time"));
    s.addMessage({
      kind: "owner-line",
      type: "message",
      from: "owner",
      to: "tl:px",
      text: "carry on",
    });
  });
  return t;
};

const rateTells = (t: T, to: string) =>
  t.db((s) => s.messagesOf([to])).filter((m) => m.text.includes("in the last hour"));
const resumedEvents = (t: T) =>
  t.db((s) => s.listEvents()).filter((e) => e.kind === "session.auto-resume");

/** Polls, then makes the TL need another resume. */
const pollThenStrand = async (t: T) => {
  await t.cli(["poll"]);
  strand(t);
};

describe("the resume rate of a TL", () => {
  test("a poll inside the gap waits and tells nobody, then the rate cap tells once", async () => {
    const t = await setup();
    await t.cli(["poll"]);
    expect(t.runner.resumes).toHaveLength(1);
    strand(t);
    t.clock.advance(4 * MIN);
    await t.cli(["poll"]);
    expect(t.runner.resumes).toHaveLength(1);
    expect(rateTells(t, "em")).toEqual([]);
    t.clock.advance(1 * MIN);
    await pollThenStrand(t);
    expect(t.runner.resumes).toHaveLength(2);
    for (let i = 0; i < 4; i++) {
      t.clock.advance(5 * MIN);
      await pollThenStrand(t);
    }
    expect(t.runner.resumes).toHaveLength(6);
    expect(resumedEvents(t)).toHaveLength(6);

    t.clock.advance(5 * MIN);
    const res = await t.cli(["poll"]);
    expect(t.runner.resumes).toHaveLength(6);
    expect(res.err).toContain("6 times in the last hour");
    expect(rateTells(t, "em")).toHaveLength(1);
    expect(rateTells(t, "em")[0]?.text).toContain("devd resume tl:px");
    t.clock.advance(5 * MIN);
    await t.cli(["poll"]);
    expect(rateTells(t, "em")).toHaveLength(1);

    // The clock is 35 minutes past the first resume. One minute short of an hour it is still refused.
    t.clock.advance(24 * MIN);
    await t.cli(["poll"]);
    expect(t.runner.resumes).toHaveLength(6);
    // Exactly 60 minutes after the first resume that resume leaves the window.
    t.clock.advance(1 * MIN);
    await t.cli(["poll"]);
    expect(t.runner.resumes).toHaveLength(7);
  });

  test("the config rate changes the numbers, and the tell goes to a running EM", async () => {
    const t = await setup({ min_gap_minutes: 1, per_hour: 2 });
    t.db((s) =>
      s.insertSession(session(t, { session_id: "em1", name: "em", role: "em", project: null })),
    );
    await t.cli(["poll"]);
    strand(t);
    t.clock.advance(1 * MIN);
    await t.cli(["poll"]);
    expect(t.runner.resumes).toHaveLength(2);
    strand(t);
    t.clock.advance(1 * MIN);
    await t.cli(["poll"]);
    expect(t.runner.resumes).toHaveLength(2);
    expect(rateTells(t, "em")).toHaveLength(1);
    expect(rateTells(t, "owner")).toEqual([]);
    await t.cli(["poll"]);
    expect(rateTells(t, "em")).toHaveLength(1);
  });
});
