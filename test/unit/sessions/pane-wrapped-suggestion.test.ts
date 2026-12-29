import { expect, test } from "bun:test";
import {
  WRAPPED_SECOND_TYPED,
  WRAPPED_SUGGESTION,
  waitingAbove,
} from "../../helpers/pane-fixtures.ts";

async function kindOf(pane: string): Promise<string | undefined> {
  const mod = await import("../../../src/sessions/pane-text.ts").catch(() => null);
  expect(mod?.promptInput).toBeDefined();
  return mod?.promptInput(pane).kind;
}

test("a two-line dim suggestion is a suggestion", async () =>
  expect(await kindOf(WRAPPED_SUGGESTION)).toBe("suggestion"));

test("one non-dim character on the second line is typed", async () =>
  expect(await kindOf(WRAPPED_SECOND_TYPED)).toBe("typed"));

test("a finished Waiting line above an idle empty box is empty", async () =>
  expect(await kindOf(waitingAbove("✻ Waiting (3s)"))).toBe("empty"));

test("a running spinner above the box is none", async () =>
  expect(await kindOf(waitingAbove("✻ Waiting… (3s)"))).toBe("none"));

test("a labeled idle prompt is empty without overwriting typed text", async () => {
  const top = `${"─".repeat(70)} devd:em ─`;
  const bottom = "─".repeat(80);
  const pane = (body: string) => ["neutral output", "", top, `❯ ${body}`, bottom, ""].join("\n");
  expect(await kindOf(pane(""))).toBe("empty");
  expect(await kindOf(pane("a real draft"))).toBe("typed");
});
