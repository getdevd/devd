import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { seedSpecState } from "../../helpers/spec-pass.ts";
import { tempDir } from "../../helpers/tmp.ts";

const card = (...scopes: string[]) =>
  `## Decided\n\n${scopes.map((s, i) => `D${i + 1} | scope: ${s} | topic: t | reason: r\n`).join("")}`;

async function run(text: string, paths: string[]): Promise<string[]> {
  const mod = await import("../../../src/tick/scope.ts").catch(() => null);
  expect(mod?.scopeOf).toBeDefined();
  const opened = Store.open(`${tempDir()}/devd.db`, new FakeClock(1_800_000_000_000));
  if (!opened.ok) throw new Error("store");
  try {
    opened.value.addSpecReview({
      card_id: "B-1",
      round: 1,
      verdict: "PASS",
      reply: "",
      draft_sha256: createHash("sha256").update(text).digest("hex"),
      draft: text,
    });
    seedSpecState(opened.value, "B-1", "PASS", text);
    return mod?.scopeOf(opened.value, "B-1", paths, text) ?? ["missing"];
  } finally {
    opened.value.close();
  }
}

test("a changed test path is accepted when the card names a source path", async () => {
  expect(
    await run(card("src/ship/ship.ts"), ["src/ship/ship.ts", "test/unit/ship/refusals.test.ts"]),
  ).toEqual([]);
});

test("a changed source path outside the scope is still listed", async () => {
  expect(
    await run(card("src/ship/ship.ts"), [
      "src/ship/ship.ts",
      "test/unit/a.test.ts",
      "src/other.ts",
    ]),
  ).toEqual(["src/other.ts"]);
});

test("a card with only scope any lists a changed test path as before", async () => {
  expect(await run(card("any"), ["test/unit/a.test.ts"])).toEqual(["test/unit/a.test.ts"]);
});

test("the test manifest and budget rows are accepted with a path scope", async () => {
  expect(
    await run(card("src/a.ts"), [
      "test/integration/manifest.json",
      "test/integration/budgets-4core.json",
    ]),
  ).toEqual([]);
});

test("a card with no scope entries keeps the legacy result for a changed test path", async () => {
  expect(await run("## Goal\n\nNo Decided section.\n", ["test/unit/a.test.ts"])).toEqual([]);
});

test("a comma inside braces does not cut the scope; each part of the list counts", async () => {
  expect(await run(card("src/{a,b}/**,docs"), ["src/b/x.ts", "docs/x.md", "lib/x.ts"])).toEqual([
    "lib/x.ts",
  ]);
});
