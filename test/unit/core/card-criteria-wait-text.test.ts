import { describe, expect, test } from "bun:test";
import { withEnvironmentFindings } from "../../../src/cli/review-spec.ts";
import type { PmvEnvironment } from "../../../src/core/config.ts";

const draft = (assert: string) =>
  [
    "## Acceptance criteria",
    "",
    "C1 | kind: unit | repo: devd | run: `bun test a` | assert: it works",
    "C2 | kind: unit | repo: devd | run: `bun test b` | assert: it also works",
    "C3 | kind: pre-merge | repo: devd | run: `bash c.sh` | assert: exit 0",
    `C4 | kind: post-deploy | actor: verifier | host: hq | repo: devd | run: \`bash check.sh\` | output: ~/.devd/evidence/x.txt | assert: ${assert}`,
    "",
  ].join("\n");
const PASS = "VERDICT: PASS\nfine";
const ENV: PmvEnvironment = { name: "hq", installed: true };

describe("a post-deploy criterion that waits", () => {
  test("turns PASS into FAIL and appends the finding of criterion 4", () => {
    const out = withEnvironmentFindings(
      PASS,
      draft(
        "run one full verify of any card on HQ. The script finds that run by its time after the install time",
      ),
      ENV,
      ["hq"],
    );
    expect(out.split("\n")[0]).toBe("VERDICT: FAIL");
    expect(out).toContain("criterion 4 waits for an event");
  });

  test("a self-contained criterion keeps PASS", () => {
    const out = withEnvironmentFindings(PASS, draft("exit status 0 and the output holds ok"), ENV, [
      "hq",
    ]);
    expect(out.split("\n")[0]).toBe("VERDICT: PASS");
    expect(out).not.toContain("waits for an event");
  });
});
