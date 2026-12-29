import { expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { exec, linkInto } from "../../helpers/cli.ts";
import { childEnv, tool } from "../../helpers/env.ts";
import { withOrigin } from "../../helpers/origin-repo.ts";
import { lastingTempDir } from "../../helpers/tmp.ts";

const ENTRY = join(import.meta.dir, "../../../src/cli/main.ts");
const STUB = `#!/bin/sh
if [ "$1" = "--version" ]; then echo "codex-cli 0.0.1"; exit 0; fi
c="$STUB_DIR/calls/$STUB_CALL"
mkdir -p "$c"
pwd > "$c/cwd"
printf '%s\\n' "$@" > "$c/argv"
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--output-schema" ]; then shift; cp "$1" "$c/schema"; fi
  shift
done
cat > "$c/stdin"
cat "$STUB_DIR/output"
exit "$(cat "$STUB_DIR/exit")"
`;

// Four CPU measurement (2026-11-04): 2926, 2978, 3050, 3227, 2932 ms; p95 3227 ms.
// Twelve sequential children have 5 s limits; setup and cleanup have 10 s.
test("public spec command uses Codex structured output, persists verdicts and enforces retries and cap", async () => {
  const home = lastingTempDir("devd-spec-codex-", () => {});
  const devd = join(home, ".devd");
  const bin = join(home, "bin");
  const stub = join(home, "stub");
  const repo = join(home, "repo");
  mkdirSync(repo, { recursive: true });
  await withOrigin(repo);
  mkdirSync(devd);
  mkdirSync(bin);
  for (const name of ["mkdir", "cp", "cat", "git"]) linkInto(bin, name, tool(name));
  mkdirSync(join(stub, "calls"), { recursive: true });
  writeFileSync(
    join(devd, "config.json"),
    JSON.stringify({ connections: {}, projects: {}, review_tool: "codex", spec: { rounds: 2 } }),
  );
  writeFileSync(join(bin, "codex"), STUB);
  chmodSync(join(bin, "codex"), 0o755);
  const draft = join(home, "draft.md");
  writeFileSync(
    draft,
    "# A small change\n\nMake the output clear.\n\n\n## Open decisions\n\nnone\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: x\n",
  );
  const db = join(devd, "devd.db");
  const rows = (card: string) => {
    const opened = Store.open(db, new FakeClock());
    if (!opened.ok) throw new Error(opened.error.kind);
    try {
      return opened.value.specReviewsForCard(card);
    } finally {
      opened.value.close();
    }
  };
  // The cards hold the draft as their saved text, so a PASS applies to a stored revision.
  const opened = Store.open(db, new FakeClock());
  if (!opened.ok) throw new Error(opened.error.kind);
  for (const card of ["A-1", "B-1", "C-1", "H-1"])
    opened.value.saveCardText({
      card_id: card,
      connection: "c",
      title: "A small change",
      description: readFileSync(draft, "utf8"),
      saved_at: 1,
    });
  opened.value.close();
  const answer = (value: unknown, exit = 0) => {
    const message = typeof value === "string" ? value : JSON.stringify(value);
    writeFileSync(
      join(stub, "output"),
      `${JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: message } })}\n`,
    );
    writeFileSync(join(stub, "exit"), String(exit));
  };
  let call = 0;
  const review = (card: string) =>
    exec({
      cmd: process.execPath,
      args: [ENTRY, "review", "spec", draft, "--card", card],
      purpose: "test: public spec review with fake codex",
      // hygiene-allow real-deadline: kill a stuck disposable CLI child; normal runs exit on completion.
      timeoutMs: 5_000,
      cwd: repo,
      env: childEnv(home, { PATH: bin, STUB_DIR: stub, STUB_CALL: String(++call) }),
    });
  const pass = {
    verdict: "PASS",
    review_text: "VERDICT: PASS\nLooks good",
    untagged_slow_criteria: [],
    real_run_criteria: [1],
    long_wait_criteria: [],
  };
  answer(pass);
  const valid = await review("A-1");
  if (valid.exitCode !== 0) throw new Error(`spec failed: ${valid.stdout} ${valid.stderr}`);
  expect(rows("A-1").map((row) => [row.verdict, row.reply])).toEqual([["PASS", pass.review_text]]);

  answer({
    verdict: "PASS",
    review_text: "VERDICT: PASS",
    untagged_slow_criteria: ["bad"],
    real_run_criteria: [1],
    long_wait_criteria: [],
  });
  const invalid = await review("B-1");
  expect(invalid.exitCode).toBe(1);
  expect(rows("B-1")[0]?.verdict).toBe("NONE");
  expect(rows("B-1")[0]?.reply).toContain("untagged_slow_criteria");
  answer(pass);
  expect((await review("B-1")).exitCode).toBe(0);
  expect(rows("B-1").map((row) => row.verdict)).toEqual(["NONE", "PASS"]);
  const capped = await review("B-1");
  expect(capped.exitCode).toBe(0);
  expect(capped.stderr).toContain("spec-unchanged");
  expect(rows("B-1").map((row) => row.verdict)).toEqual(["NONE", "PASS"]);

  for (const { card, value, field } of [
    {
      card: "E-1",
      value: {
        verdict: "PASS",
        untagged_slow_criteria: [],
        real_run_criteria: [1],
        long_wait_criteria: [],
      },
      field: "review_text",
    },
    {
      card: "F-1",
      value: {
        verdict: "PASS",
        review_text: 42,
        untagged_slow_criteria: [],
        real_run_criteria: [1],
        long_wait_criteria: [],
      },
      field: "review_text",
    },
    { card: "G-1", value: { ...pass, unexpected: true }, field: "unexpected" },
  ]) {
    answer(value);
    const result = await review(card);
    expect(result.exitCode).toBe(1);
    expect(rows(card)[0]?.verdict).toBe("NONE");
    expect(rows(card)[0]?.reply).toContain(field);
  }

  answer({
    review_text: "no verdict",
    untagged_slow_criteria: [],
    real_run_criteria: [1],
    long_wait_criteria: [],
  });
  expect((await review("H-1")).exitCode).toBe(1);
  answer({
    verdict: "FAIL",
    review_text: "VERDICT: FAIL\n- [high] Missing required result.",
    untagged_slow_criteria: [],
    real_run_criteria: [1],
    long_wait_criteria: [],
  });
  expect((await review("H-1")).exitCode).toBe(1);
  expect(rows("H-1").map((row) => row.verdict)).toEqual(["NONE", "FAIL"]);
  expect(rows("H-1")[1]?.reply).toContain("- [high] Missing required result.");

  answer({
    verdict: "FAIL",
    review_text: "VERDICT: FAIL\n- [high] Missing the required result.",
    untagged_slow_criteria: [],
    real_run_criteria: [1],
    long_wait_criteria: [],
  });
  expect((await review("C-1")).exitCode).toBe(1);
  expect(rows("C-1")[0]?.verdict).toBe("FAIL");
  const refused = await review("C-1");
  expect(refused.stderr).toContain("refused spec-unchanged");
  expect(rows("C-1")).toHaveLength(1);

  answer("failure", 1);
  expect((await review("D-1")).exitCode).toBe(1);
  expect(rows("D-1")).toHaveLength(0);
  const calls = readdirSync(join(stub, "calls"));
  expect(calls).toHaveLength(10);
  for (const call of calls) {
    const path = join(stub, "calls", call);
    expect(JSON.parse(readFileSync(join(path, "schema"), "utf8"))).toEqual({
      type: "object",
      properties: {
        verdict: { type: "string", enum: ["PASS", "FAIL"] },
        review_text: { type: "string" },
        untagged_slow_criteria: { type: "array", items: { type: "integer" } },
        real_run_criteria: { type: "array", items: { type: "integer" } },
        long_wait_criteria: { type: "array", items: { type: "integer" } },
        beyond_title_criteria: { type: "array", items: { type: "integer" } },
      },
      required: [
        "verdict",
        "review_text",
        "untagged_slow_criteria",
        "real_run_criteria",
        "long_wait_criteria",
        "beyond_title_criteria",
      ],
      additionalProperties: false,
    });
    expect(readFileSync(join(path, "argv"), "utf8")).toContain("--output-schema\n");
    // The reviewer runs in a fresh checkout of origin's head, which the review removes.
    const ranIn = readFileSync(join(path, "cwd"), "utf8").trim();
    expect(ranIn).not.toBe(repo);
    expect(existsSync(ranIn)).toBe(false);
  }
}, 75_000);
