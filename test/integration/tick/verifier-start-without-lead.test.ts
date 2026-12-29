/**
 * With a machines table and start_without_tl on, a verifier and a rehearsal start with no lead
 * session, admitted with a null attempt. With start_without_tl off, neither starts.
 */
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gateRehearsal, newestRequest } from "../../../src/pmv/rehearsal.ts";
import { automaticFill, automaticPolicy } from "../../../src/sessions/automatic-admission.ts";
import type { CommandResult } from "../../../src/tick/types.ts";
import { startRehearsalSession } from "../../../src/tick/verify-landed.ts";
import { C1, world } from "../../helpers/verify-landed-world.ts";

function noLead(startWithoutTl: boolean) {
  const w = world();
  w.ctx.config.machines = {
    hq: { slots: 4 },
    w1: { slots: 4, ssh: { host: "h", user: "u", key: "/k" } },
  };
  w.ctx.config.tick = { start_without_tl: startWithoutTl };
  const fills: unknown[] = [];
  const inner = w.ctx.seams.spawn;
  Object.assign(w.ctx.seams, {
    spawn: async (argv: readonly string[], cwd: string): Promise<CommandResult> => {
      fills.push(automaticFill() ?? null);
      return (inner ?? (async () => ({ exitCode: 1, stdout: "", stderr: "" })))(argv, cwd);
    },
  });
  const eng = w.engineer();
  w.store.recordSessionExit("test-tl-p", null);
  return { w, fills, eng };
}

test("a landed card starts one verifier with a null attempt, not on hq", async () => {
  const { w, fills } = noLead(true);
  w.land(C1);
  await w.run();
  expect(w.spawned).toHaveLength(1);
  const argv = w.spawned[0] ?? [];
  expect(argv).toContain("--verifier");
  expect(argv[argv.indexOf("--machine") + 1]).not.toBe("hq");
  expect(fills).toMatchObject([{ project: "p", verifier: true, attempt: null }]);
});

type NoLead = ReturnType<typeof noLead>;

/** Opens a rehearsal request for A-1 and starts its session; the result of the start. */
async function rehearse({ w, eng }: NoLead): Promise<boolean> {
  const session =
    typeof eng === "string" ? eng : (w.store.newestEngineerSession("A-1", true)?.session_id ?? "");
  gateRehearsal(w.store, {
    card: "A-1",
    session,
    checks: [{ n: 2, hash: "h", files: {} }],
    commits: [{ repo: null, commit: "c0ffee" }],
    frame: "f",
  });
  const request = newestRequest(w.store, "A-1");
  if (request === null) throw new Error("no request");
  const repo = w.ctx.config.projects?.p?.repo ?? "";
  return startRehearsalSession(w.ctx, "p", "A-1", repo, request);
}

test("an open rehearsal request starts one --rehearse spawn with a null attempt", async () => {
  const n = noLead(true);
  expect(await rehearse(n)).toBe(true);
  expect(n.w.spawned).toHaveLength(1);
  expect(n.w.spawned[0]).toContain("--rehearse");
  expect(n.fills).toMatchObject([{ project: "p", verifier: true, attempt: null }]);
});

test("the admission of a null-attempt verifier returns the config when the flag is on", async () => {
  const { w } = noLead(true);
  const home = join(w.ctx.env.HOME ?? "", ".devd");
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "config.json"), JSON.stringify(w.ctx.config));
  const res = await automaticPolicy(
    { project: "p", verifier: true, attempt: null, remainingMs: () => 5_000 },
    w.ctx.env,
    w.store,
    () => undefined,
    { signal: new AbortController().signal, timeoutMs: 100 },
  );
  expect(res.ok ? "" : res.error).toBe("");
});

test("with start_without_tl off neither start occurs", async () => {
  const { w, eng } = noLead(false);
  w.land(C1);
  await w.run();
  expect(w.spawned).toHaveLength(0);
  expect(w.errors().join("\n")).toContain("no live team lead for p");
  expect(eng).toBeDefined();
  expect(await rehearse({ w, fills: [], eng })).toBe(false);
  expect(w.spawned).toHaveLength(0);
  expect(w.errors().join("\n")).toContain("no rehearsal: no live team lead for p");
});
