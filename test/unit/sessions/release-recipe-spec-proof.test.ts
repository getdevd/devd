/** The release recipe in the TL prompt names the card setup steps and the installed-proof rule. */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { writeRolePrompt } from "../../../src/sessions/roles.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { tempDir } from "../../helpers/tmp.ts";

const prompt = readFileSync(writeRolePrompt(tempDir(), "tl"), "utf8")
  .replace(/\s+/g, " ")
  .replace(/`/g, "");
const sentences = prompt.split(/(?<=\.)\s+/);

const SETUP_RE =
  /^After you create the card, set milestone M5\.5, then run devd review spec on the stored text, and move the card to ready only on a pass\.$/;
const PROOF_RE =
  /^Installed runtime proof comes from the installed pmv_environment and an ordinary captured output on the named host; this output is the post-deploy proof, and a clean-source check is not installed proof\.$/;
const setup = (s: string) => SETUP_RE.test(s);
const proof = (s: string) => PROOF_RE.test(s);
/** The added sentences sit in the paragraph right after the one that files the card; found by position. */
const paragraphs = readFileSync(writeRolePrompt(tempDir(), "tl"), "utf8")
  .split(/\n\s*\n/)
  .map((p) => p.replace(/\s+/g, " ").replace(/`/g, ""));
const filing = paragraphs.findIndex((p) => p.includes("--priority high"));
const added = (paragraphs[filing + 1] ?? "").split(/(?<=\.)\s+/);

test("a release-recipe sentence orders milestone, spec review, then ready only on a pass", () => {
  expect(sentences.filter(setup).length).toBeGreaterThan(0);
  expect(
    setup("move the card to ready only on a pass; set milestone M5.5; run devd review spec"),
  ).toBe(false);
  expect(setup("set milestone M5.5, then move the card to ready only on a pass")).toBe(false);
});

test("a sentence says installed proof is the installed pmv_environment output, not a clean-source check", () => {
  expect(sentences.filter(proof).length).toBeGreaterThan(0);
  const good = sentences.find(proof) ?? "";
  expect(good).not.toBe("");
  expect(
    proof(
      good.replace(
        "this output is the post-deploy proof",
        "this output is not the post-deploy proof",
      ),
    ),
  ).toBe(false);
  expect(proof(good.replace("a clean-source check is not", "a clean-source check is"))).toBe(false);
  expect(proof(good.replace("the installed pmv_environment and ", ""))).toBe(false);
});

test("the added sentences do not restrict the checkout HEAD", () => {
  expect(filing).toBeGreaterThan(0);
  expect(added).toHaveLength(2);
  for (const s of added) expect(/\bHEAD\b/i.test(s)).toBe(false);
  expect(/\bHEAD\b/i.test("run it at the checkout HEAD")).toBe(true);
  expect(readFileSync(join(REPO_ROOT, "roles", "release.md"), "utf8")).toContain("M5.5");
});
