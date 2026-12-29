import { expect, setDefaultTimeout, test } from "bun:test";
import { engineerRepo } from "../../helpers/engineer-repo.ts";

setDefaultTimeout(90_000);

test("tell and ask to an auto: address exit 1 and store nothing", async () => {
  const t = await engineerRepo();
  for (const to of ["auto:tl:p1", "auto:em", "auto:x"]) {
    for (const verb of ["tell", "ask"]) {
      const res = await t.cli([verb, to, "x"]);
      expect(res.code).toBe(1);
      expect(res.out).toContain("refused");
    }
  }
  expect(t.db((s) => s.messagesOf(["owner", "auto:tl:p1", "auto:em", "auto:x"]))).toEqual([]);
});
