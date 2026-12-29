import { describe, expect, test } from "bun:test";
import { ran } from "../../helpers/fake-transport.ts";
import { routedTransport } from "../../helpers/fake-worker.ts";
import { CONFIG, NOW, world } from "../../helpers/tick-world.ts";

describe("unreachable notices include recorded machine power", () => {
  function noticeWorld() {
    const w = world({ ...CONFIG, tick: { escalate_to: ["owner"] } });
    const notices: string[][] = [];
    let row: Record<string, unknown> = {
      card_id: "A-1",
      machine: "vm",
      attention: "unreachable",
      error: "ssh: no route",
    };
    const calls: string[] = [];
    const tick = async () => {
      const result = await w.tick(
        ["tick"],
        {},
        {
          transport: routedTransport((c) => {
            const line = c.argv.join(" ");
            if (
              [
                "devd worker pane",
                "devd worker scan",
                "devd worker check-run",
                // The version probe of the health step.
                "devd --version",
              ].includes(line)
            )
              return ran(1, "");
            // The disk reading of a running worker is the one call the tick makes there.
            if (line === "df -B1 --output=pcent,avail /")
              return ran(0, "Use% Avail\n 10% 42949672960\n");
            calls.push(`transport: ${line}`);
            throw new Error("unexpected transport");
          }),
          providers: () => {
            calls.push("provider");
            throw new Error("unexpected provider");
          },
          git: () => async () => {
            calls.push("git");
            throw new Error("unexpected git");
          },
          tick: {
            seams: {
              scan: async () => ({
                exitCode: 0,
                stdout: JSON.stringify({ rows: [row] }),
                stderr: "",
              }),
              tell: async (argv) => {
                notices.push([...argv]);
                return { exitCode: 0, stdout: "", stderr: "" };
              },
              spawn: async () => {
                calls.push("spawn");
                throw new Error("unexpected spawn");
              },
            },
          },
        },
      );
      expect(result.code).toBe(0);
      expect(calls).toEqual([]);
    };
    const power = (machine: string, state: "stopped" | "running" | "stopping") =>
      w.db((s) => s.setMachinePower({ machine, state, changed_at: NOW, idle_polls: 0 }));
    return {
      w,
      notices,
      tick,
      power,
      setRow: (value: Record<string, unknown>) => {
        row = value;
      },
    };
  }

  test.each(["stopped", "unknown"])("matched remote episode: %s", async (state) => {
    const r = noticeWorld();
    const id = r.w.seed({ card: "A-1", machine: "vm", status: "running" });
    if (state === "stopped") r.power("vm", state);
    await r.tick();
    const first = r.w.kind("tick.flag");
    expect(first).toHaveLength(1);
    expect(first[0]?.key).toBe(`unreachable-episode:${id}:${NOW}`);
    expect(String(first[0]?.text)).toStartWith("A-1 is unreachable on vm: ssh: no route;");
    expect(String(first[0]?.text)).toEndWith(`last recorded machine power: ${state}`);
    expect(r.notices[0]?.[1]).toBe("owner");
    expect(r.notices[0]?.[2]).toBe(`devd tick: ${first[0]?.text}`);
    await r.tick();
    await r.tick();
    expect(r.w.kind("tick.flag")).toHaveLength(1);
    expect(r.notices).toHaveLength(1);
    r.setRow({ card_id: "A-1", machine: "vm", attention: "ok" });
    await r.tick();
    expect(r.w.db((s) => s.getSession(id)?.status)).toBe("running");
    r.w.clock.advance(60_000);
    r.setRow({ card_id: "A-1", machine: "vm", attention: "unreachable", error: "ssh: no route" });
    await r.tick();
    const flags = r.w.kind("tick.flag");
    expect(flags).toHaveLength(2);
    expect(flags[1]?.key).toBe(`unreachable-episode:${id}:${NOW + 60_000}`);
    expect(r.notices).toHaveLength(2);
  });

  const cases: {
    name: string;
    machine: string | null | undefined;
    seed: boolean;
    power: "stopped" | "running" | "stopping" | null;
    expected: string;
  }[] = [
    {
      name: "unmatched stopped",
      machine: "vm",
      seed: false,
      power: "stopped",
      expected: "stopped",
    },
    {
      name: "unmatched stopping",
      machine: "vm",
      seed: false,
      power: "stopping",
      expected: "stopping",
    },
    { name: "unmatched unknown", machine: "vm", seed: false, power: null, expected: "unknown" },
    { name: "hq stopped", machine: "hq", seed: true, power: "stopped", expected: "stopped" },
    { name: "hq running", machine: "hq", seed: true, power: "running", expected: "running" },
    { name: "hq unknown", machine: "hq", seed: true, power: null, expected: "unknown" },
    { name: "absent machine", machine: undefined, seed: false, power: null, expected: "unknown" },
    { name: "null machine", machine: null, seed: false, power: null, expected: "unknown" },
  ];
  test.each(cases)("fallback $name", async ({ machine, seed, power, expected }) => {
    const r = noticeWorld();
    // The stopped-worker notice is the accepted behaviour; the other flags still count.
    const flagsOf = () =>
      r.w.kind("tick.flag").filter((f) => !String(f.key).startsWith("machine-stopped:"));
    if (seed) r.w.seed({ card: "A-1", machine: "hq", status: "running" });
    if (power !== null && machine) r.power(machine, power);
    if (machine == null) r.power("?", "stopped");
    r.setRow({
      card_id: "A-1",
      ...(machine === undefined ? {} : { machine }),
      attention: "unreachable",
      error: "ssh: no route",
    });
    await r.tick();
    await r.tick();
    expect(flagsOf()).toHaveLength(0);
    await r.tick();
    const flags = flagsOf();
    const key = `unreachable:${r.w.kind("tick.run")[0]?.id}`;
    expect(flags).toHaveLength(1);
    expect(flags[0]?.key).toBe(key);
    expect(flags[0]?.text).toBe(
      `A-1 is unreachable on ${machine ?? "?"} for 3 ticks: ssh: no route; last recorded machine power: ${expected}`,
    );
    expect(r.notices[0]?.[1]).toBe("owner");
    expect(r.notices[0]?.[2]).toBe(`devd tick: ${flags[0]?.text}`);
    expect(r.notices).toHaveLength(1);
    const noticesAtThree = r.notices.map((notice) => [...notice]);
    await r.tick();
    expect(flagsOf().map((f) => f.key)).toEqual([key]);
    expect(r.notices).toEqual(noticesAtThree);
  });
});
