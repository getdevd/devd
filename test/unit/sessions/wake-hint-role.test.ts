/** A wake is a hint: each of the tl, em and engineer role texts says to read the whole inbox. */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "../../helpers/paths.ts";

const SENTENCE = "A wake is a hint: run `devd inbox` and read every pending message";
const EM_SENTENCE =
  "A wake is a hint: run `devd inbox` and read every pending message in that one call";

const TL_SENTENCE = "Treat a wake as a hint: run `devd inbox` and read every pending message.";

describe("roles say a wake is a hint", () => {
  for (const role of ["tl", "em", "engineer"]) {
    test(`${role} role text tells the role to run devd inbox and read all pending messages`, () => {
      const text = readFileSync(join(REPO_ROOT, "roles", `${role}.md`), "utf8").replace(
        /\s+/g,
        " ",
      );
      expect(text).toContain(
        role === "tl" ? TL_SENTENCE : role === "em" ? EM_SENTENCE : `${SENTENCE}.`,
      );
    });
  }
});
