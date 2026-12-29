/**
 * On a standalone install (no `machines`, no `hq`) a landed card gets its verifier on the main
 * machine with no lead session, admitted with a null attempt. A config with `machines` and no
 * lead still starts none.
 */
import { expect, test } from "bun:test";
import { automaticFill } from "../../../src/sessions/automatic-admission.ts";
import type { CommandResult } from "../../../src/tick/types.ts";
import { C1, world } from "../../helpers/verify-landed-world.ts";

/** The world, with the spawn seam wrapped to note the automatic fill it runs under. */
function standalone(withMachines: boolean) {
  const w = world();
  if (!withMachines) delete w.ctx.config.machines;
  const fills: unknown[] = [];
  const inner = w.ctx.seams.spawn;
  const wrapped = async (argv: readonly string[], cwd: string): Promise<CommandResult> => {
    fills.push(automaticFill() ?? null);
    return (inner ?? (async () => ({ exitCode: 1, stdout: "", stderr: "" })))(argv, cwd);
  };
  Object.assign(w.ctx.seams, { spawn: wrapped });
  w.engineer();
  w.land(C1);
  w.store.recordSessionExit("test-tl-p", null);
  return { w, fills };
}

test("a landed card with no lead gets a verifier on the main machine, with a null attempt", async () => {
  const { w, fills } = standalone(false);
  await w.run();
  expect(w.spawned).toHaveLength(1);
  const argv = w.spawned[0] ?? [];
  expect(argv).toContain("--verifier");
  expect(argv[argv.indexOf("--machine") + 1]).toBe("hq");
  expect(argv).not.toContain("--no-hq");
  expect(fills).toMatchObject([{ project: "p", verifier: true, attempt: null }]);
  expect(w.live()).toContain("verifier");
});

test("with a machines table and no lead the verifier is not started", async () => {
  const { w } = standalone(true);
  await w.run();
  expect(w.spawned).toHaveLength(0);
  expect(w.errors().join("\n")).toContain("no live team lead for p");
});
