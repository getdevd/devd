/** The page lists the requests and the landings of the last 7 days and counts the older ones. */
import { describe, expect, test } from "bun:test";
import { addOwnerNeed } from "../../../src/core/owner-need.ts";
import { collectPage, pageMessage, renderPage } from "../../../src/tick/digest-page.ts";
import { cosRig, T0 } from "../../helpers/cos-rig.ts";

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const now = T0 + 100 * DAY;

function setup() {
  const r = cosRig();
  const at = (t: number) => r.clock.advance(t - r.clock.now());
  const ask = (text: string, t: number) => {
    at(t);
    r.store.addMessage({ kind: "session-ask", type: "ask", from: "em1", to: "owner", text });
  };
  const landed = (card: string, t: number, verdict?: string) => {
    at(t);
    r.store.appendEvent("card.landed", { card });
    if (verdict !== undefined) {
      at(t + 1000);
      r.store.appendEvent("pmv.verdict", { card, verdict });
    }
  };
  const page = (week: boolean) => {
    at(now);
    return collectPage(r.store, r.readConfig(), {}, now, now - DAY, week);
  };
  return { r, ask, landed, page, at };
}

const seed = () => {
  const w = setup();
  w.ask("BLOCKED: young request", now - 7 * DAY);
  w.ask("BLOCKED: old request", now - 7 * DAY - MIN);
  w.at(now - 30 * DAY);
  addOwnerNeed(w.r.store, {
    card: "A-9",
    what: "need the old key",
    env: null,
    machine: "hq",
    project: "p",
    by: "eng:A-9",
  });
  w.landed("A-1", now - 7 * DAY);
  w.landed("A-2", now - 7 * DAY - MIN);
  w.landed("A-3", now - 7 * DAY, "FAIL");
  w.landed("A-4", now - 7 * DAY - MIN, "FAIL");
  w.landed("A-5", now - 30 * DAY);
  w.r.store.insertSession({
    session_id: "s-A-5",
    name: "eng:A-5",
    role: "engineer",
    card_id: "A-5",
    project: "p",
    machine: "hq",
    runtime: "claude",
    handle: "h",
    cwd: "/x",
    status: "running",
    started_at: now - 1000,
  });
  return w;
};

describe("digest page age limit", () => {
  for (const week of [false, true]) {
    test(`${week ? "weekly" : "daily"}: 7 days are listed, older ones are counted`, () => {
      const d = seed().page(week);
      expect(d.waiting.map((x) => x.text).sort()).toEqual([
        "BLOCKED: young request",
        "need the old key",
      ]);
      expect(d.olderRequests).toBe(1);
      const building = d.projects.flatMap((p) => p.building.map((c) => c.card)).sort();
      expect(building).toEqual(["A-1", "A-3", "A-5"]);
      expect(d.olderLandings).toBe(2);
      expect(pageMessage(d, "/p")).toContain("2 decisions wait");
      const html = renderPage(d);
      expect(html).toContain("1 older request is hidden");
      expect(html).toContain("devd owner --all");
      expect(html).toContain("2 older landings have no result or a FAIL");
    });
  }

  test("no older record: no line", () => {
    const w = setup();
    w.ask("BLOCKED: young request", now - DAY);
    w.landed("A-1", now - DAY);
    const d = w.page(false);
    expect(d.olderRequests).toBe(0);
    expect(d.olderLandings).toBe(0);
    const html = renderPage(d);
    expect(html).not.toContain("older request");
    expect(html).not.toContain("older landing");
  });
});
