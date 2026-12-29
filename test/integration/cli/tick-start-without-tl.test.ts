/** With `tick.start_without_tl` the tick's own spawn starts the Engineer on the capped tier, with no TL. */
import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../../../src/cli/router.ts";
import { StartRequest } from "../../../src/remote/start-request.ts";
import type { Transport } from "../../../src/remote/transport.ts";
import { engineerRepo } from "../../helpers/engineer-repo.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { ran } from "../../helpers/fake-transport.ts";
import { configuredWorker } from "../../helpers/fake-worker.ts";
import { TEST_VERSION } from "../../helpers/preflight.ts";
import { roomyWorker } from "../../helpers/roomy-worker.ts";
import { passSpec } from "../../helpers/spec-pass.ts";
import * as workerSetup from "../../helpers/worker-setup.ts";

async function rig(flag: boolean) {
  const h = await engineerRepo();
  const w = await workerSetup.setup({ underSshd: () => true });
  const path = join(h.repo.home, ".devd", "config.json");
  const original = JSON.parse(readFileSync(path, "utf8"));
  writeFileSync(
    path,
    JSON.stringify({
      ...original,
      tick: { auto_spawn: true, start_without_tl: flag },
      // The first rule names a tier above the ceiling; the ceiling wins.
      tiers: {
        low: { claude: "claude-haiku-5-5" },
        mid: { claude: "claude-sonnet-5-5" },
        high: { claude: "claude-opus-5-5" },
      },
      max_tier: "mid",
      tier_rules: [{ tier: "high" }],
      machines: {
        w1: {
          slots: 1,
          ssh: { host: "fake", user: "fake", key: "/fake" },
          repos: { p1: [w.repo.dir] },
        },
      },
    }),
  );
  writeFileSync(
    join(w.home, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "claude-opus-5-5",
      connections: original.connections,
      projects: { p1: { repo: w.repo.dir, connection: "one" } },
    }),
  );
  h.db((s) => passSpec(s, "A-1"));
  const requests: StartRequest[] = [];
  const transport: Transport = {
    async exec(_machine, argv, opts) {
      if (argv.join(" ") === "devd --version") return ran(0, `${TEST_VERSION}\n`);
      const set = configuredWorker(argv);
      if (set !== undefined) return set;
      if (argv.join(" ") === "devd worker start") {
        requests.push(StartRequest.parse(JSON.parse(opts.stdin ?? "")));
        const res = await w.cli(["worker", "start"], opts.stdin);
        return ran(res.code, res.out, res.err);
      }
      if (argv[0] === "devd" && argv[1] === "worker") {
        const res = await w.cli(argv.slice(1), opts.stdin);
        return ran(res.code, res.out, res.err);
      }
      throw new Error(`unexpected transport: ${argv.join(" ")}`);
    },
  };
  const { factory } = fakeFactory({ one: h.tracker });
  const deps = { ...h.depsOf(h.repo.dir, { DEVD_ROLE: "tl" }).deps, tracker: factory, transport };
  const spawned: string[][] = [];
  const tick = () =>
    main(["tick"], {
      ...deps,
      tick: {
        seams: {
          worker: roomyWorker,
          spawn: async (argv, cwd) => {
            spawned.push([...argv]);
            let stdout = "";
            let stderr = "";
            const exitCode = await main(argv, {
              ...deps,
              cwd,
              out: (s) => {
                stdout += s;
              },
              err: (s) => {
                stderr += s;
              },
            });
            return { exitCode, stdout, stderr };
          },
        },
      },
    });
  return { h, requests, spawned, tick };
}

test("flag on, no TL: the tick starts the Engineer on the capped tier's model", async () => {
  const t = await rig(true);
  expect(await t.tick()).toBe(0);
  expect(t.spawned.map((a) => a[3])).toEqual(["A-1"]);
  // The tier the rules name is above the ceiling: the launch gets the model of `mid`.
  expect(t.requests.map((r) => r.model)).toEqual(["claude-sonnet-5-5"]);
  const events = t.h.db((s) => s.eventsOfKind("tick.engineer-start"));
  expect(events.map((e) => e.data)).toMatchObject([
    { card: "A-1", tier: "mid", suggested: "mid", rule: "scheduler" },
  ]);
  const session = t.h.db((s) => s.listSessions().find((r) => r.role === "engineer"));
  expect(events[0]?.data.session).toBe(session?.session_id);
  const blockers = JSON.stringify(t.h.db((s) => s.eventsOfKind("tick.blocker", "tick.error")));
  expect(blockers).not.toContain("no live TL");
});

test("flag off with the same store: the tick starts no Engineer", async () => {
  const t = await rig(false);
  expect(await t.tick()).toBe(0);
  expect(t.spawned).toEqual([]);
  expect(t.requests).toEqual([]);
  expect(t.h.db((s) => s.eventsOfKind("tick.engineer-start"))).toEqual([]);
});
