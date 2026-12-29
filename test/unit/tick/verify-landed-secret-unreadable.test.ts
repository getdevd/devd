import { expect, test } from "bun:test";
import { unmetOwnerNeeds } from "../../../src/core/owner-need.ts";
import { C1, world } from "../../helpers/verify-landed-world.ts";

const REFUSED =
  "devd spawn: refused verifier secret unreadable: SHOP_PW: the Secret Manager read failed: Secret Manager answered HTTP 403";

test("a verifier start refused for an unreadable secret opens one credential need, once", async () => {
  const w = world();
  w.engineer();
  w.land(C1);
  Object.assign(w.ctx.seams, {
    spawn: async () => ({ exitCode: 1, stdout: "", stderr: `${REFUSED}\n` }),
  });
  for (let pass = 0; pass < 3; pass++) await w.run();
  const needs = unmetOwnerNeeds(w.store).filter((n) => n.kind === "credential");
  expect(needs).toHaveLength(1);
  expect(needs[0]?.resource).toBe("verifier-secret-shop-pw");
  expect(needs[0]?.what).toContain("SHOP_PW");
  expect(w.store.runningSessions().some((r) => r.verifier === true)).toBe(false);
});
