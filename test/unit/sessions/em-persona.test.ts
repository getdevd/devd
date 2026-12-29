/**
 * The EM prompt carries a persona read from `em-persona.md` beside the roles directory.
 * Expected texts are built here from the role files, not through `roles.ts`.
 */
import { describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type * as Roles from "../../../src/sessions/roles.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { tempDir } from "../../helpers/tmp.ts";

const role = (name: string) => readFileSync(join(REPO_ROOT, "roles", `${name}.md`), "utf8");
const KAI =
  "Your name is Kai. Use they/them for yourself. Write like a calm, direct colleague in a chat app. Use plain words and short sentences. Add no tags, and no card ids unless the owner asks for one.";
const em = (persona: string) =>
  `${role("em")}\n## Who you are\n\n${persona}\n\n${role("autonomy")}\n${role("environment-recovery")}`;

const isName = (n: string): n is "engineer" | "tl" => n === "engineer" || n === "tl";

/** A temp home with its `roles` directory path, and the persona file path. */
function home() {
  const root = tempDir();
  return { dir: join(root, "roles"), file: join(root, "em-persona.md") };
}
// Loaded inside each test, so a base without the new export fails by assertion, not on load.
const roles = (): Promise<typeof Roles> => import("../../../src/sessions/roles.ts");
const written = async (dir: string) =>
  readFileSync((await roles()).writeRolePrompt(dir, "em"), "utf8");

describe("the EM persona", async () => {
  test("the default applies when no file exists", async () => {
    const { dir } = home();
    expect((await roles()).EM_PERSONA_DEFAULT).toBe(KAI);
    expect(await written(dir)).toBe(em(KAI));
  });

  test("the file text is trimmed and replaces the default", async () => {
    const { dir, file } = home();
    writeFileSync(file, "\n  Your name is Sam. Use she/her for yourself.  \n\n");
    const text = await written(dir);
    expect(text).toBe(em("Your name is Sam. Use she/her for yourself."));
    expect(text).not.toContain("Kai");
  });

  test("an empty or white-space-only file gives the default", async () => {
    const { dir, file } = home();
    writeFileSync(file, "");
    expect(await written(dir)).toBe(em(KAI));
    writeFileSync(file, "  \n\t\n");
    expect(await written(dir)).toBe(em(KAI));
  });

  test("a directory in place of the file gives the default, quietly", async () => {
    const { dir, file } = home();
    mkdirSync(file, { recursive: true });
    const spy = spyOn(process.stderr, "write");
    try {
      expect(await written(dir)).toBe(em(KAI));
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  test("other roles do not change with or without a persona file", async () => {
    const { dir, file } = home();
    const want: Record<"engineer" | "tl", string> = {
      engineer: `${role("engineer")}\n${role("autonomy")}`,
      tl: [
        role("tl"),
        role("tl-scan"),
        role("release"),
        role("autonomy"),
        role("environment-recovery"),
      ].join("\n"),
    };
    const check = async () => {
      for (const name of Object.keys(want).filter(isName)) {
        const text = readFileSync((await roles()).writeRolePrompt(dir, name, "ask"), "utf8");
        expect(text).toBe(want[name]);
        expect(text).not.toContain("Sam");
        expect(text).not.toContain("## Who you are");
      }
    };
    await check();
    writeFileSync(file, "Your name is Sam.");
    await check();
  });

  test("an edit shows at the next call", async () => {
    const { dir, file } = home();
    writeFileSync(file, "Your name is Sam.");
    expect(await written(dir)).toContain("Sam");
    writeFileSync(file, "Your name is Ash.");
    const text = await written(dir);
    expect(text).toContain("Ash");
    expect(text).not.toContain("Sam");
  });
});
