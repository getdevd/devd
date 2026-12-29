import { describe, expect, test } from "bun:test";
import { withEnvironmentFindings } from "../../../src/cli/review-spec.ts";
import { draftRecords } from "../../../src/core/card-criteria.ts";
import type { PmvEnvironment } from "../../../src/core/config.ts";
import { proofClassFindings } from "../../../src/pmv/pmv.ts";

const card = (...records: string[]) => `## Acceptance criteria\n\n${records.join("\n")}\n`;
const ENV: PmvEnvironment = { name: "s", base_url: "https://s.example.test" };
const HOSTS = ["example-vm-5"];

const find = (...records: string[]): string[] =>
  proofClassFindings(draftRecords(card(...records)), HOSTS);

for (const kind of ["e2e", "post-deploy"]) {
  describe(`${kind} host`, () => {
    const record = (host: string) =>
      `C1 | kind: ${kind} | actor: verifier | host: ${host} | output: ~/o.txt | assert: x`;

    test("hq, local and a machine of the config pass; an unknown name is named", () => {
      for (const host of ["hq", "local", "example-vm-5"]) expect(find(record(host))).toEqual([]);
      const f = find(record("nowhere"));
      expect(f).toHaveLength(1);
      expect(f[0]).toContain("nowhere");
    });
  });
}

test("a unit criterion names no host and gets no finding", () => {
  expect(find("C1 | kind: unit | assert: a")).toEqual([]);
});

describe("withEnvironmentFindings", () => {
  test("a PASS becomes FAIL when only a new finding exists", () => {
    const text = card("C1 | kind: e2e | actor: verifier | host: nowhere | output: ~/o | assert: a");
    const out = withEnvironmentFindings("VERDICT: PASS\nfine", text, ENV, []);
    expect(out).toStartWith("VERDICT: FAIL\nfine\n");
    expect(out).toContain("host nowhere is not a valid host");
  });

  test("a passing text with valid kinds and hosts is unchanged", () => {
    const text = card(
      "C1 | kind: unit | assert: a",
      "C2 | kind: e2e | actor: verifier | host: example-vm-5 | output: ~/o | assert: b",
    );
    const reply = "VERDICT: PASS\nfine";
    expect(withEnvironmentFindings(reply, text, ENV, ["example-vm-5"])).toBe(reply);
  });

  test("new findings come after the existing kinds, in criterion order", () => {
    const text = card(
      "C1 | kind: e2e | actor: verifier | host: nowhere | output: ~/o | assert: a",
      "C2 | kind: pre-merge | assert: b",
      "C3 | kind: post-merge | host: hq | tools: browser | assert: c",
    );
    const out = withEnvironmentFindings("VERDICT: FAIL\nx", text, undefined, []);
    expect(out.split("\n")).toEqual([
      "VERDICT: FAIL",
      "x",
      "- [high] FAIL: criterion 1 is tagged [e2e] but the repo config has no pmv_environment, so it can never pass. Preserve this observation and configure pmv_environment for the required post-deploy environment. (code check)",
      "- [high] FAIL: criterion 1 is tagged [e2e] but host nowhere is not a valid host. Valid hosts: hq, local. (code check)",
      "- [high] FAIL: criterion 3 is tagged [post-merge] but needs network, which that phase lacks, so it can never pass (phases that have them: pre-merge, post-deploy, e2e). Move it to one of those phases. (code check)",
    ]);
  });
});
