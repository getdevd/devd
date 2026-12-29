import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { err } from "../../../src/core/result.ts";
import { createCalls, newCards, setup } from "../../helpers/followup-file.ts";

const ADD = ["improve", "add", "--title", "Shorter prompts", "--goal", "Cut tokens"];

/** A team with a Ready state apart from Todo, so a card in the wrong one shows. */
const STATES = [
  { id: "b1", name: "Backlog", type: "backlog" },
  { id: "t1", name: "Todo", type: "unstarted" },
  { id: "r1", name: "Ready", type: "unstarted" },
];

/** The shared setup, with `Ready` as the connection's ready state. */
function team() {
  const t = setup(STATES);
  const path = join(t.home, ".devd", "config.json");
  const config = JSON.parse(readFileSync(path, "utf8"));
  config.connections.one.states.ready = "Ready";
  writeFileSync(path, JSON.stringify(config));
  return t;
}

type T = ReturnType<typeof setup>;

/** A proposal with two criteria; approved unless `approve` is false. */
async function proposal(t: T, opts: { approve?: boolean; setting?: boolean } = {}) {
  const flags = opts.setting === true ? ["--changes-setting"] : [];
  const added = await t.cli([
    ...ADD,
    "--criterion",
    "A is fast",
    "--criterion",
    "B is small",
    ...flags,
  ]);
  const id = added.out.trim();
  if (opts.approve !== false) await t.cli(["improve", "approve", id, "--by", "owner"]);
  return id;
}
const apply = (t: T, id: string, extra: Partial<Parameters<T["cli"]>[1]> = {}) =>
  t.cli(["improve", "apply", id, "--project", "p1"], extra);

describe("devd improve apply", () => {
  test("files one Todo card with the title, goal and numbered criteria", async () => {
    const t = team();
    const id = await proposal(t);
    const res = await apply(t, id);
    expect(res).toMatchObject({ code: 0, out: "FAKE-100\n" });
    expect(t.one.cards.get("FAKE-100")).toMatchObject({
      title: "Shorter prompts",
      state: { name: "Todo" },
    });
    const body = t.one.descriptions.get("FAKE-100") ?? "";
    expect(body).toContain("Cut tokens");
    expect(body).toContain("1. A is fast\n2. B is small");
    expect(createCalls(t.one)).toBe(1);
  });

  test("a second run files nothing and prints the first card id", async () => {
    const t = team();
    const id = await proposal(t);
    await apply(t, id);
    const again = await apply(t, id);
    expect(again).toMatchObject({ code: 0, out: "FAKE-100\n" });
    expect(newCards(t.one)).toEqual(["FAKE-100"]);
    expect(createCalls(t.one)).toBe(1);
  });

  test("a proposal with no approval is refused and files nothing", async () => {
    const t = team();
    const id = await proposal(t, { approve: false });
    const res = await apply(t, id);
    expect(res.code).not.toBe(0);
    expect(res.err).toContain("no recorded approval");
    expect(createCalls(t.one)).toBe(0);
  });

  test("a setting change with no replay report is refused and files nothing", async () => {
    const t = team();
    const id = await proposal(t, { setting: true });
    const res = await apply(t, id);
    expect(res.code).not.toBe(0);
    expect(res.err).toContain("no replay report");
    expect(createCalls(t.one)).toBe(0);
  });

  test("a setting change with a replay report is filed", async () => {
    const t = team();
    const id = await proposal(t, { setting: true });
    const report = join(t.home, "report.json");
    writeFileSync(report, "{}");
    await t.cli(["improve", "attach-report", id, report]);
    expect(await apply(t, id)).toMatchObject({ code: 0, out: "FAKE-100\n" });
  });

  test("the card is not ready and the config is untouched", async () => {
    const t = team();
    const configPath = join(t.home, ".devd", "config.json");
    const before = readFileSync(configPath, "utf8");
    const id = await proposal(t);
    await apply(t, id);
    expect(t.one.cards.get("FAKE-100")?.state.name).toBe("Todo");
    expect(t.one.calls.filter((c) => c.op === "setState")).toHaveLength(1);
    expect(readFileSync(configPath, "utf8")).toBe(before);
  });

  test("the link is stored before the move, so a run after a cut-off files no second card", async () => {
    const t = team();
    const id = await proposal(t);
    const setState = t.one.setState.bind(t.one);
    t.one.setState = async () => err({ kind: "request-failed", detail: "cut off" });
    const cut = await apply(t, id);
    expect(cut.code).toBe(1);
    expect(cut.out).toBe("");
    const links = join(t.home, ".devd", "proposals", "links.json");
    expect(existsSync(links)).toBe(true);
    expect(JSON.parse(readFileSync(links, "utf8"))[id]).toMatchObject({ card: "FAKE-100" });
    expect(t.one.cards.get("FAKE-100")?.state.name).toBe("Backlog");
    t.one.setState = setState;
    const again = await apply(t, id);
    expect(again).toMatchObject({ code: 0, out: "FAKE-100\n" });
    expect(t.one.cards.get("FAKE-100")?.state.name).toBe("Todo");
    expect(createCalls(t.one)).toBe(1);
  });

  test("a run cut off after the tracker made the card adopts it and files no second", async () => {
    const t = team();
    const id = await proposal(t);
    const create = t.one.createCard.bind(t.one);
    t.one.createCard = async (input) => {
      await create(input);
      throw new Error("killed");
    };
    const cut = await apply(t, id);
    expect(cut.code).not.toBe(0);
    expect(cut.out).toBe("");
    expect(newCards(t.one)).toEqual(["FAKE-100"]);
    t.one.createCard = create;
    const again = await apply(t, id);
    expect(again).toMatchObject({ code: 0, out: "FAKE-100\n" });
    expect(newCards(t.one)).toEqual(["FAKE-100"]);
    expect(t.one.cards.get("FAKE-100")?.state.name).toBe("Todo");
  });

  test("two runs at once file exactly one card", async () => {
    const t = team();
    const id = await proposal(t);
    let open = () => {};
    t.one.createGate = new Promise<void>((r) => {
      open = r;
    });
    const a = apply(t, id);
    const b = apply(t, id);
    try {
      // A run that ends without filing (the command is missing) ends the wait too.
      await Promise.race([t.one.waitForCalls("createCard", 1), a, b]);
    } finally {
      open();
    }
    const [ra, rb] = await Promise.all([a, b]);
    expect([ra.code, rb.code]).toEqual([0, 0]);
    expect([ra.out, rb.out]).toEqual(["FAKE-100\n", "FAKE-100\n"]);
    expect(createCalls(t.one)).toBe(1);
  });
});
