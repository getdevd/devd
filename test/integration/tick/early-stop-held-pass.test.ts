/**
 * Six held states keep an Engineer running under the landed stop and the idle stop, each as its
 * own real tmux session, through the real tick pass. A free control session in the same pass
 * is stopped, so the rule did run.
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { pollUntil } from "../../helpers/race.ts";
import { tempDir } from "../../helpers/tmp.ts";

const MIN = 60_000;

/** The replay helpers, loaded inside the test so a base without them fails by assertion. */
async function replay() {
  const mod = await import("../../helpers/no-progress-run.ts");
  expect(mod.openTickWorld).toBeDefined();
  return { openTickWorld: mod.openTickWorld, land: mod.land, stops: mod.stops };
}
type Hold = "verifier" | "tool" | "exempt" | "ask" | "pending";
const HOLDS: Hold[] = ["verifier", "tool", "exempt", "ask", "pending"];
const EXEMPT = ["E-1", "E-2"];

type Tmux = (...args: string[]) => Promise<{ stdout: string }>;
type Replay = Awaited<ReturnType<typeof replay>>;
type World = Awaited<ReturnType<Replay["openTickWorld"]>>;

/**
 * Starts one held Engineer; with `landed` its card has landed and closed out. A verifier is
 * started by `devd spawn engineer --verifier` after a builder and a landing of its card.
 */
async function startHeld(
  world: World,
  land: Replay["land"],
  hold: Hold,
  n: number,
  landed: boolean,
  toolDir: string,
  panes: Map<string, Tmux>,
) {
  const { store } = world.life;
  const card = hold === "exempt" ? (landed ? "E-1" : "E-2") : `H-${n}`;
  if (hold === "verifier") {
    // The verifier of a landed card: its builder is spawned, the card lands and the builder is stopped first.
    await world.spawnEngineer(card);
    land(store, card, false);
    await world.stop(`eng:${card}`);
  }
  const { id, tmux } = await world.spawnEngineer(card, hold === "verifier" ? ["--verifier"] : []);
  panes.set(id, tmux);
  if (hold === "verifier") expect(store.getSession(id)?.verifier).toBe(true);
  if (hold === "tool") {
    // The tool is a child in a group of its own and ends with the shell, so none is left over.
    const line = `setsid tail --pid=$$ -s 0.1 -f /dev/null & echo $! > ${toolDir}/t${n}; tmux -L devd-${id} wait-for -S up${n}; wait`;
    await tmux("send-keys", "-t", `devd-${id}`, line, "Enter");
    expect((await tmux("wait-for", `up${n}`)).exitCode).toBe(0);
  }
  if (hold === "ask")
    store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: `eng:${card}`,
      to: "tl:p",
      text: "q?",
    });
  if (hold === "pending")
    store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "tl:p",
      to: `eng:${card}`,
      text: "m",
    });
  if (landed) land(store, card);
  return id;
}

test("a held session is stopped by neither rule; a free control is", async () => {
  const { openTickWorld, land, stops } = await replay();
  const toolDir = tempDir("held-tool-");
  const world = await openTickWorld({
    slots: 16,
    watchdog: { idle_minutes: 1, exempt_cards: EXEMPT },
  });
  try {
    const { store } = world.life;
    const held: string[] = [];
    const panes: Parameters<typeof startHeld>[6] = new Map();
    for (const hold of HOLDS)
      for (const landed of [true, false])
        held.push(await startHeld(world, land, hold, held.length + 1, landed, toolDir, panes));
    const control = (await world.spawnEngineer("C-1")).id;
    // The pending message is older than 10 minutes when the pass runs.
    world.clock.advance(11 * MIN);
    await world.pass();
    // The free control gets its one nudge and the stop follows after the nudge window.
    expect(store.getSession(control)?.status).toBe("running");
    // The control reads its inbox and goes on ignoring the nudge.
    store.ackMessages(
      store.pendingMessages(["eng:C-1"]).map((m) => m.id),
      ["eng:C-1"],
    );
    world.clock.advance(6 * MIN);
    await world.pass();
    expect(held).toHaveLength(10);
    for (const id of held) {
      expect(store.getSession(id)?.status, id).toBe("running");
      expect(stops(store, id), id).toEqual([]);
      // A woken session is restarted by the tick; its pane runs the stub, never a model CLI.
      const start = await panes.get(id)?.(
        "list-panes",
        "-t",
        `devd-${id}`,
        "-F",
        "#{pane_start_command}",
      );
      expect(start?.stdout).toContain("while read");
    }
    expect(store.getSession(control)?.status).toBe("gone");
    expect(stops(store, control)).toEqual(["idle 1 minutes"]);
  } finally {
    await world.close();
    // The tool polls for the end of its shell every 0.1 s: wait until each has ended.
    const alive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    const pids = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].flatMap((n) => {
      try {
        return [Number(readFileSync(join(toolDir, `t${n}`), "utf8"))];
      } catch {
        return [];
      }
    });
    expect(await pollUntil(() => pids.every((p) => !alive(p)), 5_000)).toBe(true);
  }
}, 70000);
