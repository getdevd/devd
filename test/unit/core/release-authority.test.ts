/** `release.authority` and `release.staging_command`: the repo config keys and the generated release text. */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type ReleaseMode, RepoConfig } from "../../../src/core/config.ts";
import type { ReleasePolicy } from "../../../src/sessions/roles.ts";
import { tempDir } from "../../helpers/tmp.ts";

const BASE = { lint: ["l"], test: ["t"], test_report: "r.xml" };
const MODES: ReleaseMode[] = ["auto", "merge", "ask"];
const STAGING = ["deploy", "--env", "staging"];
const ROLES_DIR = join(import.meta.dir, "..", "..", "..", "roles");

const roles = async () => {
  const mod = await import("../../../src/sessions/roles.ts");
  expect(mod.releaseInstructions).toBeDefined();
  return mod;
};

describe("the config keys", () => {
  test("a config with only mode gives authority owner and no staging_command", () => {
    const r = RepoConfig.parse({ ...BASE, release: { mode: "auto" } }).release;
    expect(r.authority).toBe("owner");
    expect(r.staging_command).toBeUndefined();
  });

  test("a config with no authority loads as owner", () => {
    expect(RepoConfig.parse(BASE).release.authority).toBe("owner");
  });

  test("an explicit authority owner loads as owner", () => {
    const res = RepoConfig.safeParse({ ...BASE, release: { authority: "owner" } });
    expect(res.success).toBe(true);
    expect(res.data?.release).toEqual(RepoConfig.parse(BASE).release);
    expect(res.data?.release.authority).toBe("owner");
  });

  test("authority em and staging_command load", () => {
    const res = RepoConfig.safeParse({
      ...BASE,
      release: { authority: "em", staging_command: STAGING },
    });
    expect(res.success).toBe(true);
    expect(res.data?.release.authority).toBe("em");
    expect(res.data?.release.staging_command).toEqual(STAGING);
  });

  test("bad values fail with the key name", () => {
    const bad: [unknown, string][] = [
      [{ authority: "boss" }, "release.authority"],
      [{ staging_command: [] }, "release.staging_command"],
      [{ staging_command: "deploy" }, "release.staging_command"],
      [{ staging_command: ["a", 1] }, "release.staging_command"],
    ];
    for (const [release, key] of bad) {
      const res = RepoConfig.safeParse({ ...BASE, release });
      expect(res.success).toBe(false);
      expect(res.error?.issues[0]?.path.join(".").startsWith(key)).toBe(true);
    }
  });
});

describe("the generated release instructions", () => {
  test("authority em tells the EM to decide without an owner ask, in every mode", async () => {
    const { releaseInstructions } = await roles();
    for (const mode of MODES) {
      const text = releaseInstructions({ mode, authority: "em" });
      expect(text).toContain("The EM decides");
      expect(text).toContain("does not ask the owner");
    }
  });

  test("authority owner tells the EM to ask the owner, in every mode", async () => {
    const { releaseInstructions } = await roles();
    for (const mode of MODES) {
      const text = releaseInstructions({ mode, authority: "owner" });
      expect(text).toContain("The EM asks the owner before");
      expect(text).not.toContain("does not ask the owner");
    }
  });

  test("no staging_command holds no staging step", async () => {
    const { releaseInstructions } = await roles();
    for (const mode of MODES) {
      expect(releaseInstructions({ mode, authority: "em" })).not.toMatch(/staging/i);
    }
  });

  test("in mode ask, staging_command orders merge first and stops on a failed merge", async () => {
    const { releaseInstructions } = await roles();
    const text = releaseInstructions({ mode: "ask", authority: "em", staging_command: STAGING });
    expect(text.indexOf("1. Merge.")).toBeGreaterThan(-1);
    expect(text.indexOf("2. Run the staging command")).toBeGreaterThan(text.indexOf("1. Merge."));
    expect(text).toContain(JSON.stringify(STAGING));
    expect(text).toContain(
      "If the merge fails, stop, tell the TL, and do not run the staging command.",
    );
  });

  test("in mode ask with a command, every byte of the TL and EM prompts is as before", async () => {
    const { writeRolePrompt } = await roles();
    const persona =
      "Your name is Kai. Use they/them for yourself. Write like a calm, direct colleague in a chat app. Use plain words and short sentences. Add no tags, and no card ids unless the owner asks for one.";
    const part = (name: string) => readFileSync(join(ROLES_DIR, `${name}.md`), "utf8");
    const release = part("release");
    const cut = (from: string, to?: string) =>
      release.slice(release.indexOf(from), to === undefined ? undefined : release.indexOf(to));
    // The `ask` recipe of a repo whose EM decides, composed as the code composes it.
    const emRecipe = `${release.slice(0, release.indexOf("You own releases"))}You own releases. This repo's \`release.authority\` is \`em\`: the EM decides the release and you do not ask the owner.

${cut("### When to ask", "Ask once per version").replace("### When to ask", "### When to release").replace("Ask about a release only when", "Release only when")}### The decision

The EM's decision stands in for the owner's yes. Ask the EM with \`devd ask em "release <version> now?"\`, note the id. Only the release waits; continue independent supervision, then end your turn without waiting or polling for the answer. Act only on the EM's answer that starts with \`yes\` (case-insensitive) and has the id of your ask as its \`reply_to\`.

${cut("### The release card").replace(
  'devd card comment <id> "owner approved release <version>: answer <msg-id>"',
  'devd card comment <id> "EM approved release <version>: answer <msg-id>"',
)}`;
    const authorityLine = {
      owner:
        "This repo's `release.authority` is `owner` (release.mode ask). The EM asks the owner before the release or the merge to main.",
      em: "This repo's `release.authority` is `em` (release.mode ask). The EM decides the release or the merge to main and does not ask the owner. This replaces any other rule that sends a release or merge question to the owner.",
    };
    const tail = `${part("autonomy")}\n${part("environment-recovery")}`;
    const authorities: ("owner" | "em")[] = ["owner", "em"];
    for (const authority of authorities) {
      const generated = [
        "## Release authority",
        "",
        authorityLine[authority],
        "",
        "## Staging deploy",
        "",
        'Order: 1. Merge. 2. Run the staging command `["deploy","--env","staging"]`.',
        "If the merge fails, stop, tell the TL, and do not run the staging command.",
        "",
        "",
      ].join("\n");
      const policy: ReleasePolicy = { mode: "ask", authority, staging_command: STAGING };
      const prompt = (role: "tl" | "em") =>
        readFileSync(writeRolePrompt(join(tempDir(), "roles"), role, policy), "utf8");
      const recipe = authority === "em" ? emRecipe : release;
      expect(prompt("tl")).toBe(
        `${part("tl")}\n${part("tl-scan")}\n${recipe}\n${generated}${tail}`,
      );
      expect(prompt("em")).toBe(
        `${part("em")}\n## Who you are\n\n${persona}\n\n${generated}${tail}`,
      );
    }
  });

  test("in mode auto or merge, the TL and EM prompts hold no staging step and no order to run the command", async () => {
    const { releaseInstructions, writeRolePrompt } = await roles();
    const tlAndEm: ("tl" | "em")[] = ["tl", "em"];
    const tickModes: ReleaseMode[] = ["auto", "merge"];
    const authorities: ReleasePolicy["authority"][] = ["owner", "em"];
    for (const mode of tickModes) {
      for (const authority of authorities) {
        const with_: ReleasePolicy = { mode, authority, staging_command: STAGING };
        const texts = [releaseInstructions(with_)];
        for (const role of tlAndEm) {
          const text = readFileSync(writeRolePrompt(tempDir(), role, with_), "utf8");
          // The command changes nothing: the prompt is the one of a repo with no command.
          expect(text).toBe(
            readFileSync(writeRolePrompt(tempDir(), role, { mode, authority }), "utf8"),
          );
          texts.push(text);
        }
        for (const text of texts) {
          expect(text).not.toContain("Staging deploy");
          expect(text).not.toMatch(/staging command/i);
          expect(text).not.toContain(JSON.stringify(STAGING));
          expect(text).not.toContain(STAGING.join(" "));
        }
      }
    }
  });

  test("with authority em the whole TL prompt holds no order to ask the owner, in every mode", async () => {
    const { writeRolePrompt } = await roles();
    for (const mode of MODES) {
      const text = readFileSync(
        writeRolePrompt(tempDir(), "tl", { mode, authority: "em" }),
        "utf8",
      );
      expect(text).not.toContain('devd ask owner "release');
      expect(text).not.toContain("needs the owner's recorded yes");
      expect(text).not.toContain("owner approved release");
      expect(text).toContain("The EM decides");
    }
  });

  test("the TL and EM prompts carry the text", async () => {
    const { writeRolePrompt } = await roles();
    const policy: ReleasePolicy = { mode: "ask", authority: "em", staging_command: STAGING };
    const tlAndEm: ("tl" | "em")[] = ["tl", "em"];
    for (const role of tlAndEm) {
      const plain = readFileSync(writeRolePrompt(tempDir(), role, "ask"), "utf8");
      expect(plain).not.toContain("Release authority");
      const text = readFileSync(writeRolePrompt(tempDir(), role, policy), "utf8");
      expect(text).toContain("The EM decides");
      expect(text).toContain("2. Run the staging command");
    }
  });
});
