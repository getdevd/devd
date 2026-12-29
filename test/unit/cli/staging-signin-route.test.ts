import { expect, test } from "bun:test";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { depsFor, homeWith } from "../../helpers/hq-world.ts";

test("devd staging-signin is a command: --help prints its usage and exits 0", async () => {
  const out: string[] = [];
  const errs: string[] = [];
  const home = homeWith({ claude_model: "m", projects: {} });
  const deps = depsFor(
    { home, clock: new FakeClock(0) },
    (t) => out.push(t),
    (t) => errs.push(t),
  );
  const code = await main(["staging-signin", "--help"], deps);
  expect(errs.join("")).toBe("");
  expect(out.join("")).toContain("usage: devd staging-signin --email");
  expect(code).toBe(0);
});
