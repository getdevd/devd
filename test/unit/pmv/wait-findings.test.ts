import { describe, expect, test } from "bun:test";
import type { CriterionRecord } from "../../../src/core/card-criteria.ts";
import { waitFindings } from "../../../src/pmv/pmv.ts";

const rec = (
  n: number,
  kind: CriterionRecord["kind"],
  run: string[],
  assert: string,
): CriterionRecord => ({
  n,
  kind,
  actor: kind === "post-deploy" || kind === "e2e" ? "verifier" : null,
  host: null,
  repo: null,
  tools: [],
  run,
  output: null,
  assert,
});

describe("waitFindings", () => {
  test("one finding for each of the three wait patterns", () => {
    const found = waitFindings([
      rec(
        1,
        "post-deploy",
        ["bash check.sh"],
        "run one full verify of any card on HQ. The script finds that run by its time after the install time",
      ),
      rec(2, "post-deploy", ["bash check.sh"], "the output shows a run of another card"),
      rec(
        3,
        "post-deploy",
        ["bash check.sh"],
        "the verifier waits for the next tick, then reads it",
      ),
      rec(4, "post-deploy", ["bash check.sh"], "the script finds that run by its time"),
    ]);
    expect(found).toHaveLength(4);
    expect(found[0]).toContain("criterion 1");
    expect(found[2]).toContain("criterion 3");
    expect(found[0]).toContain("Produce the evidence in your own command");
  });

  test("none for a self-contained post-deploy criterion", () => {
    expect(
      waitFindings([
        rec(1, "post-deploy", ["bash check.sh"], "exit status 0 and the output holds `ok`"),
        rec(2, "post-deploy", ["bash check.sh"], "the page waits for the load event"),
        rec(3, "post-deploy", ["bash check.sh"], "the output names another card in its header"),
        rec(
          4,
          "post-deploy",
          ["bash check.sh"],
          "run the command; any card id in the output is ignored",
        ),
      ]),
    ).toEqual([]);
  });

  test("an e2e criterion with the wording in assert, a post-deploy one with it in run", () => {
    const found = waitFindings([
      rec(1, "e2e", ["bash a.sh"], "the verifier sleeps until a deploy lands"),
      rec(2, "post-deploy", ["bash check.sh # the verifier waits for a job"], "exit 0"),
    ]);
    expect(found).toHaveLength(2);
  });

  test("none for a unit or pre-merge criterion with the same wording", () => {
    const text = "run one verify of any card; finds that run by its time";
    expect(
      waitFindings([
        rec(1, "unit", ["bun test a"], text),
        rec(2, "pre-merge", ["bun test b"], text),
      ]),
    ).toEqual([]);
  });
});
