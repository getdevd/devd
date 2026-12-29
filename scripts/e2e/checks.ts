export interface Evidence {
  run_id: string;
  card_done: boolean;
  commit: string;
  pmv: {
    verdict: "PASS" | "FAIL";
    commit: string;
    waived: boolean;
    open_failures: number;
  };
  hidden_on_commit: boolean;
  hidden_on_base: boolean;
  session_linked: boolean;
  verify_linked: boolean;
  review_linked: boolean;
  by_bootstrap: boolean;
  comment_only: boolean;
  /** Session ids the collector saw. */
  sessions?: string[];
}

export interface Check {
  name: string;
  ok: boolean;
  evidence: string;
}

export interface Verdict {
  pass: boolean;
  checks: Check[];
}

export function evaluate(e: Evidence): Verdict {
  const checks: Check[] = [
    { name: "card_done", ok: e.card_done, evidence: `card_done=${e.card_done}` },
    {
      name: "hidden_passes_on_commit",
      ok: e.hidden_on_commit,
      evidence: `hidden_on_commit=${e.hidden_on_commit}`,
    },
    {
      name: "hidden_fails_on_base",
      ok: !e.hidden_on_base,
      evidence: `hidden_on_base=${e.hidden_on_base}`,
    },
    {
      name: "session_linked",
      ok: e.session_linked,
      evidence: `session_linked=${e.session_linked}`,
    },
    {
      name: "verify_linked",
      ok: e.verify_linked,
      evidence: `verify_linked=${e.verify_linked}`,
    },
    {
      name: "review_linked",
      ok: e.review_linked,
      evidence: `review_linked=${e.review_linked}`,
    },
    {
      name: "not_by_bootstrap",
      ok: !e.by_bootstrap,
      evidence: `by_bootstrap=${e.by_bootstrap}`,
    },
    {
      name: "not_comment_only",
      ok: !e.comment_only,
      evidence: `comment_only=${e.comment_only}`,
    },
    {
      name: "pmv_pass",
      ok: e.pmv.verdict === "PASS",
      evidence: `pmv.verdict=${e.pmv.verdict}`,
    },
    {
      name: "pmv_not_waived",
      ok: !e.pmv.waived,
      evidence: `pmv.waived=${e.pmv.waived}`,
    },
    {
      name: "pmv_no_open_failures",
      ok: e.pmv.open_failures === 0,
      evidence: `pmv.open_failures=${e.pmv.open_failures}`,
    },
    {
      name: "pmv_same_commit",
      ok: e.pmv.commit !== "" && e.pmv.commit === e.commit,
      evidence: `pmv.commit=${e.pmv.commit} commit=${e.commit}`,
    },
  ];
  return { pass: checks.every((c) => c.ok), checks };
}
