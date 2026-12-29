import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { roleText } from "../../../src/eval/role.ts";
import { writeRolePrompt } from "../../../src/sessions/roles.ts";
import { tempDir } from "../../helpers/tmp.ts";

const read = (name: string) =>
  readFileSync(new URL(`../../../roles/${name}.md`, import.meta.url), "utf8");
test("live EM/TL and evaluation prompts carry identical recovery instructions", () => {
  const roles: ("em" | "tl")[] = ["em", "tl"];
  for (const role of roles) {
    const live = readFileSync(writeRolePrompt(tempDir(), role), "utf8");
    expect(live).toContain(read("environment-recovery"));
    expect(roleText(role)).toBe(live);
  }
});
test("Engineer prompt remains byte-for-byte the existing role plus autonomy", () => {
  const live = readFileSync(writeRolePrompt(tempDir(), "engineer"), "utf8");
  expect(live).toBe(`${read("engineer")}\n${read("autonomy")}`);
  expect(live).not.toContain("## Environment recovery (EM and TL)");
});

test("Engineer local-service authority replaces the unconditional missing-setup stop", () => {
  const text = `${read("engineer")} ${read("engineer-reference")}`.replace(/\s+/g, " ");
  expect(text).toContain("a stopped service is not a missing tool");
  expect(text).toContain("Outside the local-service recovery of your prompt, if setup is absent");
  expect(text).toContain(
    "After each attempt rerun the original failed command and read its exit status",
  );
  expect(text).toContain("never count a new error as a reset");
  expect(text).toContain("Install no machine tool and write no config");
  expect(text).toContain(
    "Never give a local-service recovery shared or production effects, data deletion, installation, new spend or credential/access changes",
  );
  const tl = read("tl");
  expect(tl).toContain("or run `devd ship`, `devd done` or `devd verify`");
  expect(read("tl-reference")).toContain(
    "Start an already-installed, repository-documented, disposable local test service as project-local recovery",
  );
});
