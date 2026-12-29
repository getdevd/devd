/**
 * The origin refusal of a card that cites a value its file lacks: the stored blocker names the
 * check and the missing file, and holds no cited value in its detail or its remedy.
 * Command: bun test test/unit/cli/origin-blocker-text.test.ts
 */
import { expect, test } from "bun:test";
import { join } from "node:path";
import { originRefusal } from "../../../src/cli/spec-origin-check.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { openRefusalBlocker } from "../../../src/tick/blocker.ts";
import { fakeNameGit } from "../../helpers/fake-name-git.ts";
import { tempDir } from "../../helpers/tmp.ts";

const VALUE = "sk-live-0123456789abcdef";

test("a cited value and a cited missing file: the blocker holds the file, never the value", async () => {
  const root = tempDir();
  const clone = join(root, "clone");
  const files = { "src/a.ts": "const port = 5433;\n" };
  const git = () => async (req: { readonly args: readonly string[] }) => {
    const stdout = fakeNameGit(files)(req.args);
    return ok({ exitCode: stdout === null ? 128 : 0, stdout: stdout ?? "", stderr: "" });
  };
  const text = `# c\n\nRepo: p\n\n## Where the code is\n\n\`src/a.ts\` holds \`${VALUE}\`; \`src/gone.ts\` too.\n`;
  const refused = await originRefusal(
    { cwd: clone, env: { HOME: root }, clock: new FakeClock(1), git, out: () => {} },
    { connections: {}, projects: { p: { repo: clone } } },
    join(root, ".devd"),
    text,
    "p",
  );
  expect(refused?.cause).toBe("spec-review.origin");
  expect(refused?.code).toBe("card-mismatch");
  const opened = Store.open(join(root, "d.db"), new FakeClock(1));
  if (!opened.ok || refused === null) throw new Error("setup");
  const b = openRefusalBlocker(opened.value, "p", "A-1", refused, { kind: "origin" });
  expect(b?.detail).toBe("card-mismatch: the card does not match origin:");
  expect(b?.remedy).toContain("src/gone.ts");
  expect(`${b?.detail}\n${b?.remedy}`).not.toContain(VALUE);
  expect(b?.remedy_kind).toBe("card-edit");
  opened.value.close();
});
