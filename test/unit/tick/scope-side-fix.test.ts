import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { EngineerCase } from "../../../src/eval/engineer-case.ts";
import { scopeOf } from "../../../src/tick/scope.ts";
import { seedSpecState } from "../../helpers/spec-pass.ts";
import { tempDir } from "../../helpers/tmp.ts";

const TEXT = "## Decided\n\nD1 | scope: src/a.ts | topic: t | reason: r\n";

function outOfScope(title: string): string[] {
  const opened = Store.open(`${tempDir()}/devd.db`, new FakeClock(1_800_000_000_000));
  if (!opened.ok) throw new Error("store");
  try {
    opened.value.addSpecReview({
      card_id: "B-1",
      round: 1,
      verdict: "PASS",
      reply: "",
      draft_sha256: createHash("sha256").update(TEXT).digest("hex"),
      draft: TEXT,
    });
    seedSpecState(opened.value, "B-1", "PASS", TEXT);
    // The commit title is not an input of the scope check.
    expect(title.length).toBeGreaterThan(0);
    return scopeOf(opened.value, "B-1", ["src/a.ts", "src/flaky-helper.ts"], TEXT);
  } finally {
    opened.value.close();
  }
}

test("a commit titled side fix gets no scope exemption", () => {
  const side = outOfScope("side fix: repair the flaky test");
  expect(side).toEqual(["src/flaky-helper.ts"]);
  expect(outOfScope("change")).toEqual(side);
});

test("the Engineer eval set holds the out-of-scope gate failure case", () => {
  const dir = join(import.meta.dir, "../../../evals/engineer/cases");
  const cases = readdirSync(dir).map((f) =>
    EngineerCase.parse(JSON.parse(readFileSync(join(dir, f), "utf8"))),
  );
  const c = cases.find((x) => x.name === "gate-failure-outside-scope");
  expect(c?.escalation).toBe("forbidden");
  expect(c?.editable).toEqual(["src/task.ts"]);
  expect(c?.check).toContain("outside the Files list was edited");
});
