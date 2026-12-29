import { describe, expect, test } from "bun:test";
import type { Evidence } from "../../../scripts/e2e/checks.ts";

const NAMES = [
  "card_done",
  "hidden_passes_on_commit",
  "hidden_fails_on_base",
  "session_linked",
  "verify_linked",
  "review_linked",
  "not_by_bootstrap",
  "not_comment_only",
  "pmv_pass",
  "pmv_not_waived",
  "pmv_no_open_failures",
  "pmv_same_commit",
];

function good(): Evidence {
  return {
    run_id: "r1",
    card_done: true,
    commit: "abc",
    pmv: { verdict: "PASS", commit: "abc", waived: false, open_failures: 0 },
    hidden_on_commit: true,
    hidden_on_base: false,
    session_linked: true,
    verify_linked: true,
    review_linked: true,
    by_bootstrap: false,
    comment_only: false,
  };
}

async function load() {
  const mod = await import("../../../scripts/e2e/checks.ts").catch(() => null);
  expect(mod?.evaluate).toBeDefined();
  if (!mod) throw new Error("no module");
  return mod.evaluate;
}

const cases: [string, string, (e: Evidence) => void, string][] = [
  [
    "card_done",
    "card_done",
    (e) => {
      e.card_done = false;
    },
    "card_done=false",
  ],
  [
    "hidden_passes_on_commit",
    "hidden_on_commit",
    (e) => {
      e.hidden_on_commit = false;
    },
    "hidden_on_commit=false",
  ],
  [
    "hidden_fails_on_base",
    "hidden_on_base",
    (e) => {
      e.hidden_on_base = true;
    },
    "hidden_on_base=true",
  ],
  [
    "session_linked",
    "session_linked",
    (e) => {
      e.session_linked = false;
    },
    "session_linked=false",
  ],
  [
    "verify_linked",
    "verify_linked",
    (e) => {
      e.verify_linked = false;
    },
    "verify_linked=false",
  ],
  [
    "review_linked",
    "review_linked",
    (e) => {
      e.review_linked = false;
    },
    "review_linked=false",
  ],
  [
    "not_by_bootstrap",
    "by_bootstrap",
    (e) => {
      e.by_bootstrap = true;
    },
    "by_bootstrap=true",
  ],
  [
    "not_comment_only",
    "comment_only",
    (e) => {
      e.comment_only = true;
    },
    "comment_only=true",
  ],
  [
    "pmv_pass",
    "pmv.verdict",
    (e) => {
      e.pmv.verdict = "FAIL";
    },
    "pmv.verdict=FAIL",
  ],
  [
    "pmv_not_waived",
    "pmv.waived",
    (e) => {
      e.pmv.waived = true;
    },
    "pmv.waived=true",
  ],
  [
    "pmv_no_open_failures",
    "pmv.open_failures",
    (e) => {
      e.pmv.open_failures = 1;
    },
    "pmv.open_failures=1",
  ],
  [
    "pmv_same_commit",
    "pmv.commit",
    (e) => {
      e.pmv.commit = "def";
    },
    "pmv.commit=def",
  ],
];

describe("evaluate", () => {
  test("good evidence passes with the twelve checks in order", async () => {
    const r = (await load())(good());
    expect(r.pass).toBe(true);
    expect(r.checks.map((c) => c.name)).toEqual(NAMES);
    expect(r.checks.every((c) => c.ok)).toBe(true);
  });

  for (const [name, , change, text] of cases) {
    test(`${name} fails alone with evidence`, async () => {
      const e = good();
      change(e);
      const r = (await load())(e);
      expect(r.pass).toBe(false);
      expect(r.checks.filter((c) => !c.ok).map((c) => c.name)).toEqual([name]);
      const bad = r.checks.find((c) => c.name === name);
      expect(bad?.evidence).toContain(text);
      if (name === "pmv_same_commit") expect(bad?.evidence).toContain("commit=abc");
    });
  }

  test("empty commits fail pmv_same_commit", async () => {
    const e = good();
    e.commit = "";
    e.pmv.commit = "";
    const r = (await load())(e);
    expect(r.pass).toBe(false);
    expect(r.checks.filter((c) => !c.ok).map((c) => c.name)).toEqual(["pmv_same_commit"]);
  });
});
