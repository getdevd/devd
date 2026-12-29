import { describe, expect, test } from "bun:test";
import type { Config } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import type { CommandResult } from "../../../src/tick/types.ts";
import { C1, world } from "../../helpers/verify-landed-world.ts";

const worker = { slots: 2, ssh: { host: "h", user: "u", key: "/k" } };
const machines: Config["machines"] = {
  hq: { slots: 4, engineers: true },
  w1: { ...worker, engineers: false, repos: { p: ["/w1/p"] } },
  w2: { ...worker, engineers: true, repos: { p: ["/w2/p"] } },
};
const BAD: CommandResult = {
  exitCode: 1,
  stdout: "",
  stderr: "devd spawn: refused no-fit: w1: takes no Engineers\n",
};

/** A world whose spawn refuses as `BAD`, with the engineer and landing in place. */
function refusing() {
  const w = world();
  w.ctx.config.machines = machines;
  const attempts: string[][] = [];
  Object.assign(w.ctx.seams, {
    spawn: async (argv: readonly string[]): Promise<CommandResult> => {
      attempts.push([...argv]);
      return BAD;
    },
  });
  w.engineer();
  w.land(C1);
  return { w, attempts };
}

/** The failure of a card is its open blocker: no message is sent for it. */
const noFitTold = (w: ReturnType<typeof refusing>["w"]) =>
  w.store
    .listBlockers()
    .map((b) => [b.detail])
    .filter((t) => t.join(" ").includes("no-fit"));

describe("verifier spawn that names a machine without Engineers", () => {
  test("is tried once and one blocker names the hosts to name instead", async () => {
    const { w, attempts } = refusing();
    await w.run();
    w.clock.advance(70_000);
    await w.run();
    await w.run();
    expect(attempts).toHaveLength(1);
    const told = noFitTold(w);
    expect(told).toHaveLength(1);
    const text = told[0]?.join(" ") ?? "";
    expect(text).toContain("A-1");
    expect(text).toContain("w1: takes no Engineers");
    expect(text).toContain("change the host to one of: hq, w2");
  });

  test("a new card text allows one new attempt", async () => {
    const { w, attempts } = refusing();
    await w.run();
    w.store.saveCardText({
      card_id: LinearId.parse("A-1"),
      connection: "c",
      title: "T",
      description:
        "## Acceptance criteria\n\nC1 | kind: post-deploy | actor: verifier | host: hq | output: /var/proofs/out.txt | assert: Live.\n",
      saved_at: 2,
    });
    await w.run();
    await w.run();
    expect(attempts).toHaveLength(2);
    expect(noFitTold(w)).toHaveLength(1);
  });

  test("a send that is down changes nothing: the blocker opens once, with no new spawn", async () => {
    const { w, attempts } = refusing();
    const send = w.ctx.tell;
    Object.assign(w.ctx, { tell: async () => ({ exitCode: 1, stdout: "", stderr: "down" }) });
    await w.run();
    expect(noFitTold(w)).toHaveLength(1);
    Object.assign(w.ctx, { tell: send });
    await w.run();
    await w.run();
    expect(w.told).toEqual([]);
    expect(attempts).toHaveLength(1);
    expect(noFitTold(w)).toHaveLength(1);
  });

  test("a no-free-machine refusal keeps its path and sends no TL report", async () => {
    const { w, attempts } = refusing();
    Object.assign(w.ctx.seams, {
      spawn: async (argv: readonly string[]): Promise<CommandResult> => {
        attempts.push([...argv]);
        return { exitCode: 1, stdout: "", stderr: "devd spawn: refused no-free-machine: full\n" };
      },
    });
    await w.run();
    await w.run();
    expect(attempts).toHaveLength(2);
    expect(noFitTold(w)).toHaveLength(0);
  });
});
