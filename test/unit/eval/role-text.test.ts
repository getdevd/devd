import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { writeRolePrompt } from "../../../src/sessions/roles.ts";
import { tempDir } from "../../helpers/tmp.ts";

test("the eval role text is the text a default session of that role gets", async () => {
  const mod = await import("../../../src/eval/role.ts").catch(() => null);
  expect(mod?.roleText).toBeDefined();
  const dir = tempDir();
  expect(mod?.roleText("em")).toBe(readFileSync(writeRolePrompt(dir, "em"), "utf8"));
  expect(mod?.roleText("tl")).toBe(readFileSync(writeRolePrompt(dir, "tl"), "utf8"));
  expect(mod?.roleText("em")).not.toBe(mod?.roleText("tl"));
});
