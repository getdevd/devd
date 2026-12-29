import { describe, expect, test } from "bun:test";
import { type CriterionRecord, readCriteria } from "../../../src/core/card-criteria.ts";
import { capabilityNamesOf } from "../../../src/machines/capabilities.ts";
import { fitFinding } from "../../../src/pmv/phase-table.ts";
import {
  criteriaOf,
  criterionBlock,
  fitFindings,
  hostsOfCriteria,
  missingEnvironmentFindings,
  namedHostCriteria,
  proofClassFindings,
  runCommands,
} from "../../../src/pmv/pmv.ts";
import { hasPostDeploy, postDeployCriteria, verifierCriteria } from "../../../src/pmv/report.ts";
import { verifierMessage } from "../../../src/sessions/verifier-message.ts";

/** One card of five records; `say` is the assert of each record. */
const card = (say: (n: number) => string) =>
  [
    "## Acceptance criteria",
    "",
    `C1 | kind: unit | assert: ${say(1)}`,
    `C2 | kind: pre-merge | host: local | run: \`bun test a\` | assert: ${say(2)}`,
    `C3 | kind: post-merge | host: hq | tools: browser | assert: ${say(3)}`,
    `C4 | kind: post-deploy | actor: verifier | host: hq | output: \\~/.devd/proofs/x/a.txt | assert: ${say(4)}`,
    `C5 | kind: e2e | actor: tick | host: local | output: /var/proofs/e2e.txt | assert: ${say(5)}`,
    "",
  ].join("\n");

const PLAIN = card((n) => `check ${n}`);
const HOSTILE = card(
  (n) =>
    `**\\[post-deploy\\] [e2e] [post-merge]** check ${n} host: x actor: person run: \`rm -rf x\` output: y tools: nope repo: z`,
);

const read = (text: string): readonly CriterionRecord[] => {
  const got = readCriteria(text);
  if (!got.ok) throw new Error(JSON.stringify(got.error));
  return got.value;
};

/** Every reader's answer for the card, as one value. */
function answers(records: readonly CriterionRecord[]) {
  const four = records.find((r) => r.n === 4);
  return {
    verifier: verifierCriteria(records),
    hasPostDeploy: hasPostDeploy(records),
    postDeploy: postDeployCriteria(records),
    phases: criteriaOf(records),
    runs: runCommands(records),
    named: namedHostCriteria(records),
    hosts: hostsOfCriteria(records, [1, 2, 3, 4, 5]),
    proofClass: proofClassFindings(records, []),
    missingEnv: missingEnvironmentFindings(records),
    fit: fitFindings(records),
    fit4: four === undefined ? null : fitFinding(four),
    tools3: capabilityNamesOf(criterionBlock(records, 3)?.tools ?? []),
  };
}

/** The criteria lines of the verifier message: those between "Your criteria:" and the report command. */
const messageLines = (records: readonly CriterionRecord[]) => {
  const lines = verifierMessage({
    card: "A-1",
    records,
    landed: [{ repo: null, commit: "c0ffee" }],
  }).split("\n");
  const from = lines.indexOf("Your criteria:") + 1;
  return lines.slice(from, lines.findIndex((l) => l.startsWith("Report with")) - 1);
};

describe("every reader reads the stored records", () => {
  const plain = answers(read(PLAIN));

  test("the literal values of the five-record card", () => {
    expect(plain.verifier).toEqual([3, 4, 5]);
    expect(plain.hasPostDeploy).toBe(true);
    expect(plain.postDeploy).toEqual([4]);
    expect(plain.phases).toEqual({ checked: [1, 4, 5], preMerge: [2], postMerge: [3] });
    expect(plain.runs).toEqual([{ n: 2, commands: ["bun test a"] }]);
    expect(plain.named).toEqual([4]);
    expect(plain.hosts).toEqual(["local", "hq"]);
    expect(plain.proofClass).toEqual([]);
    expect(plain.missingEnv).toHaveLength(2);
    expect(plain.missingEnv[0]).toContain("criterion 4 is tagged [post-deploy]");
    expect(plain.missingEnv[1]).toContain("criterion 5 is tagged [e2e]");
    expect(plain.fit).toHaveLength(1);
    expect(plain.fit[0]).toContain("criterion 3 is tagged [post-merge] but needs network");
    expect(plain.fit4).toBeNull();
    expect(plain.tools3).toEqual(["browser"]);
    expect(messageLines(read(PLAIN))).toEqual([
      "3. kind: post-merge | host: hq | tools: browser | assert: check 3",
      "4. kind: post-deploy | actor: verifier | host: hq | output: ~/.devd/proofs/x/a.txt | assert: check 4",
      "   Proof path: ~/.devd/proofs/x/a.txt",
      "5. kind: e2e | actor: tick | host: local | output: /var/proofs/e2e.txt | assert: check 5",
      "   Proof path: /var/proofs/e2e.txt",
    ]);
  });

  test("an assert that holds other kinds' tags, bold and field-like text changes no value", () => {
    const hostile = answers(read(HOSTILE));
    expect(hostile).toEqual(plain);
    const lines = messageLines(read(HOSTILE));
    expect(lines.filter((l) => l.includes("Proof path"))).toEqual(
      messageLines(read(PLAIN)).filter((l) => l.includes("Proof path")),
    );
    expect(lines[0]).toContain(
      "assert: **\\[post-deploy\\] [e2e] [post-merge]** check 3 host: x actor: person",
    );
  });

  test("the records of the hostile card differ from the plain card in the assert only", () => {
    const a = read(PLAIN);
    const b = read(HOSTILE);
    expect(b.map(({ assert: _, ...rest }) => rest)).toEqual(
      a.map(({ assert: _, ...rest }) => rest),
    );
    expect(b[3]?.assert).toContain("run: `rm -rf x`");
  });
});
