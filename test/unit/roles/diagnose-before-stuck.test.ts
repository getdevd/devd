import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const text = readFileSync(join(import.meta.dir, "../../../roles/engineer.md"), "utf8").replace(
  /\s+/g,
  " ",
);

test("devd stuck follows a named cause, or an unknown cause with the evidence listed", () => {
  expect(text).toContain(
    "name the cause, or say the cause is `unknown` and list the evidence you read and tried",
  );
  expect(text).toContain("the failing code path, the logs and the card's runbook");
});

test("the fixes inside authority are listed and each is followed by a rerun", () => {
  expect(text).toContain(
    "a documented reset, another existing test account in the same environment, or a config in your own worktree",
  );
  expect(text).toContain("Rerun the failed command after each fix");
});

test("the spend, production and credential ban stays and the credential ban is explicit", () => {
  expect(text).toContain(
    "Never give a local-service recovery shared or production effects, data deletion, installation, new spend or credential/access changes",
  );
  expect(text).toContain("Never create, copy or change a credential or billing setting");
  expect(text).toContain("another existing test account in the same environment");
});
