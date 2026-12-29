import { expect, test } from "bun:test";
import { initCommand } from "../../../src/cli/init.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { depsFor, homeWith } from "../../helpers/hq-world.ts";

function run(args: string[]) {
  let out = "";
  let err = "";
  const deps = depsFor(
    { home: homeWith({}), clock: new FakeClock(0) },
    (t) => {
      out += t;
    },
    (t) => {
      err += t;
    },
  );
  return initCommand(args, deps).then((code) => ({ code, out, err }));
}

test("devd init --help prints the usage and exits 0 without running init", async () => {
  expect(await run(["--help"])).toEqual({ code: 0, out: "usage: devd init\n", err: "" });
});

test("devd init with another argument still exits with the usage error", async () => {
  const r = await run(["extra"]);
  expect(r.code).not.toBe(0);
  expect(r.err).toContain("takes no arguments");
});
