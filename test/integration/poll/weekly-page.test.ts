/** The digest page of a Monday is the weekly form; the other days keep the daily form. */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { LinearId } from "../../../src/core/ids.ts";
import { collectPage, renderPage } from "../../../src/tick/digest-page.ts";
import { cosRig } from "../../helpers/cos-rig.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Sunday 2027-06-06 00:00 UTC; Monday 2027-06-07 is in British summer time. */
const SUNDAY = Date.UTC(2027, 5, 6);
const MONDAY_LOCAL_0030 = SUNDAY + DAY - HOUR + 30 * 60_000;
const ZONE = { em: { timezone: "Europe/London" } };

function world() {
  const r = cosRig(ZONE);
  let n = 0;
  /** A card with a title, an Engineer that started at `start` and landings with their verdicts. */
  const shipped = (id: string, start: number | null, ...landings: [number, string | null][]) => {
    r.store.saveCardText({
      card_id: LinearId.parse(id),
      connection: "c",
      title: `Title of ${id}`,
      description: "x",
      saved_at: start ?? landings[0]?.[0] ?? 0,
    });
    if (start !== null)
      r.store.insertSession({
        session_id: `s-${id}-${n++}`,
        name: `eng:${id}`,
        role: "engineer",
        card_id: id,
        project: "p",
        machine: "hq",
        runtime: "claude",
        handle: "h",
        cwd: "/x",
        status: "gone",
        started_at: start,
      });
    for (const [t, verdict] of landings) {
      r.clock.advance(t - r.clock.now());
      r.store.appendEvent("card.landed", { card: id });
      if (verdict !== null) r.store.appendEvent("pmv.verdict", { card: id, verdict });
    }
  };
  const page = (now: number, force = false) =>
    collectPage(r.store, r.readConfig(), {}, now, SUNDAY + 6 * HOUR, force);
  return { r, shipped, page };
}

/** Cards in the week of 05-31 to 06-06 and in the weeks before it. */
function seed(w: ReturnType<typeof world>) {
  const at = (m: number, d: number, h: number) => Date.UTC(2027, m - 1, d, h);
  w.shipped("A-1", at(6, 1, 2), [at(6, 1, 12), "PASS"]);
  w.shipped("A-2", at(5, 30, 12), [at(6, 2, 12), "PASS"]);
  w.shipped("A-3", at(6, 2, 12), [at(6, 3, 12), "PASS"]);
  w.shipped("A-4", at(6, 4, 12), [at(6, 6, 12), "PASS"]);
  w.shipped("A-5", at(5, 20, 12), [at(5, 25, 12), "PASS"], [at(5, 26, 12), "PASS"]);
  w.shipped("A-6", at(5, 20, 12), [at(5, 26, 12), "FAIL"]);
  w.shipped("A-7", at(5, 1, 12), [at(5, 4, 12), "PASS"]);
  w.shipped("A-8", at(1, 1, 12), [at(1, 2, 12), "PASS"]);
}

describe("weekly digest page", () => {
  test("form: Monday is weekly, also at 00:30 local time on a Sunday in UTC; Sunday and Tuesday are daily", async () => {
    const w = world();
    expect(w.page(MONDAY_LOCAL_0030).form).toBe("weekly");
    expect(w.page(SUNDAY + DAY + 12 * HOUR).form).toBe("weekly");
    expect(w.page(SUNDAY + 12 * HOUR).form).toBe("daily");
    expect(w.page(SUNDAY + 2 * DAY + 12 * HOUR).form).toBe("daily");
    expect(w.page(SUNDAY + 2 * DAY + 12 * HOUR, true).form).toBe("weekly");
  });

  test("content: parts in order, news, 8 bars, the week in the blocks, 3 slow spots", () => {
    const w = world();
    seed(w);
    const d = w.page(SUNDAY + DAY + 5 * HOUR);
    expect(d.form).toBe("weekly");
    expect(d.news.map((c) => c.card)).toEqual(["A-4"]);
    expect(d.bars.map((b) => b.shipped)).toEqual([0, 0, 0, 1, 0, 0, 1, 4]);
    expect(d.bars.at(-1)?.day).toBe("2027-06-06");
    const p = d.projects.find((x) => x.name === "p");
    expect(p?.shipped.map((c) => c.card).sort()).toEqual(["A-1", "A-2", "A-3", "A-4"]);
    expect(d.slow.map((s) => [s.card, s.ms / DAY])).toEqual([
      ["A-2", 3],
      ["A-4", 2],
      ["A-3", 1],
    ]);
    const html = renderPage(d);
    const order = [
      "Waiting for you",
      "Shipped since the last digest",
      "Shipped, last 8 weeks",
      "<h2>p</h2>",
      "Slow spots",
    ].map((s) => html.indexOf(s));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect([...html.matchAll(/<div class="bar"><span>(\d+)<\/span>/g)]).toHaveLength(8);
    expect(html).toContain("Title of A-1 (A-1)");
    const news = html.slice(order[1], order[2]);
    expect(news).toContain("A-4");
    expect(news).not.toContain("A-1");
  });

  test("daily form keeps its 7 bars and no weekly parts", () => {
    const w = world();
    seed(w);
    const html = renderPage(w.page(SUNDAY + 2 * DAY + 12 * HOUR));
    expect([...html.matchAll(/<div class="bar"><span>(\d+)<\/span>/g)]).toHaveLength(7);
    expect(html).not.toContain("Slow spots");
  });

  test("poll: Monday stores 1 digest and 1 weekly page", async () => {
    const w = world();
    seed(w);
    w.r.addEm();
    for (let t = SUNDAY + DAY; t < SUNDAY + 2 * DAY; t += 10 * 60_000) {
      w.r.clock.advance(t - w.r.clock.now());
      await w.r.pass();
    }
    const digests = w.r.store
      .eventsOfKind("owner.push-class")
      .filter((e) => e.data.push_kind === "digest");
    expect(digests).toHaveLength(1);
    const dir = join(w.r.dot, "digests");
    expect(readdirSync(dir)).toEqual(["2027-06-07.html"]);
    expect(readFileSync(join(dir, "2027-06-07.html"), "utf8")).toContain("Slow spots");
  });
});
