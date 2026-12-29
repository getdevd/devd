import { describe, expect, test } from "bun:test";
import { cardNextRig } from "../../helpers/card-next-rig.ts";

const tl = { DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: "tl1" };

describe("devd card next", () => {
  test("the pick takes the pinned cards first, in order; a held card is passed over", async () => {
    const t = cardNextRig();
    t.session("tl1", "tl");
    expect((await t.pick())[0]).toBe("A-3");
    expect((await t.cli(["next", "A-1", "A-2", "--project", "p"], tl)).code).toBe(0);
    expect((await t.pick()).slice(0, 2)).toEqual(["A-1", "A-2"]);
    t.session("eng1", "engineer", "w_A-1");
    expect((await t.pick())[0]).toBe("A-2");
  });

  test("a second list replaces the first", async () => {
    const t = cardNextRig();
    t.session("tl1", "tl");
    await t.cli(["next", "A-1", "A-2", "--project", "p"], tl);
    await t.cli(["next", "A-4", "--project", "p"], tl);
    expect(t.pins()).toEqual(["w_A-4"]);
  });

  test("a repeated id is refused and the list is unchanged", async () => {
    const t = cardNextRig();
    t.session("tl1", "tl");
    await t.cli(["next", "A-1", "--project", "p"], tl);
    const res = await t.cli(["next", "A-2", "A-4", "A-2", "--project", "p"], tl);
    expect(res.code).toBe(1);
    expect(res.err).toContain("A-2 is given twice");
    expect(t.pins()).toEqual(["w_A-1"]);
  });

  test("an unknown id or one of another project refuses the whole list", async () => {
    const t = cardNextRig();
    t.session("tl1", "tl");
    await t.cli(["next", "A-1", "--project", "p"], tl);
    for (const bad of ["A-99", "B-1"]) {
      const res = await t.cli(["next", "A-2", bad, "--project", "p"], tl);
      expect(res.code).toBe(1);
      expect(t.pins()).toEqual(["w_A-1"]);
    }
  });

  test("a done card leaves the list at the move; a card that is not ready stays, skipped", async () => {
    const t = cardNextRig();
    t.session("tl1", "tl");
    await t.cli(["next", "A-5", "A-1", "A-2", "A-4", "--project", "p"], tl);
    expect((await t.pick()).slice(0, 3)).toEqual(["A-1", "A-2", "A-4"]);
    expect(t.pins()).toEqual(["w_A-5", "w_A-1", "w_A-2", "w_A-4"]);
    expect(
      (
        await t.cli([
          "move",
          "A-1",
          "done",
          "--override",
          "--reason",
          "fixture closeout",
          "--project",
          "p",
        ])
      ).code,
    ).toBe(0);
    expect(t.pins()).toEqual(["w_A-5", "w_A-2", "w_A-4"]);
  });

  test("a canceled card leaves the list at the move", async () => {
    const t = cardNextRig();
    t.session("tl1", "tl");
    await t.cli(["next", "A-1", "A-2", "--project", "p"], tl);
    expect((await t.cli(["move", "A-2", "canceled", "--project", "p"])).code).toBe(0);
    expect(t.pins()).toEqual(["w_A-1"]);
  });

  test("--clear empties one project's list only; projects are independent", async () => {
    const t = cardNextRig();
    t.session("tl1", "tl");
    await t.cli(["next", "A-1", "--project", "p"], tl);
    await t.cli(["next", "B-1", "--project", "q"], tl);
    await t.cli(["next", "A-2", "--project", "p"], tl);
    expect(t.pins("q")).toEqual(["w_B-1"]);
    expect((await t.pick("q"))[0]).toBe("B-1");
    expect((await t.cli(["next", "--clear", "--project", "p"], tl)).code).toBe(0);
    expect(t.pins("p")).toEqual([]);
    expect(t.pins("q")).toEqual(["w_B-1"]);
  });

  test("an empty list and a list of cards not ready leave the pick as it is", async () => {
    const t = cardNextRig();
    t.session("tl1", "tl");
    const today = ["A-3", "A-4", "A-2", "A-1"];
    expect(await t.pick()).toEqual(today);
    expect((await t.cli(["next", "A-5", "--project", "p"], tl)).code).toBe(0);
    expect(t.pins()).toEqual(["w_A-5"]);
    expect(await t.pick()).toEqual(today);
    expect((await t.cli(["next", "--clear", "--project", "p"], tl)).code).toBe(0);
    expect(await t.pick()).toEqual(today);
  });

  test("an EM or TL may change the list; every other caller is refused", async () => {
    const t = cardNextRig();
    t.session("tl1", "tl");
    t.session("em1", "em");
    t.session("eng1", "engineer");
    t.session("g1", "groomer");
    expect((await t.cli(["next", "A-1", "--project", "p"], tl)).code).toBe(0);
    const em = { DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: "em1" };
    expect((await t.cli(["next", "A-2", "--project", "p"], em)).code).toBe(0);
    for (const env of [
      { DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: "eng1" },
      {},
      { DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: "g1" },
      { DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: "nobody" },
    ]) {
      expect((await t.cli(["next", "A-4", "--project", "p"], env)).code).toBe(1);
      expect((await t.cli(["next", "--clear", "--project", "p"], env)).code).toBe(1);
      expect(t.pins()).toEqual(["w_A-2"]);
    }
  });

  test("a held pinned card is not in the pick, even when no other pin is left", async () => {
    const t = cardNextRig();
    t.session("tl1", "tl");
    await t.cli(["next", "A-1", "--project", "p"], tl);
    t.session("eng1", "engineer", "w_A-1");
    expect(await t.pick()).not.toContain("A-1");
    expect((await t.pick())[0]).toBe("A-3");
  });

  test("the role is checked before the key: a caller without a key is refused, not a setup error", async () => {
    const t = cardNextRig();
    t.session("tl1", "tl");
    t.session("eng1", "engineer");
    const noKey = { DEVD_TEST_KEY: "" };
    expect(
      (
        await t.cli(["next", "A-1", "--project", "p"], {
          ...noKey,
          DEVD_SESSION_SECRET: "test-secret",
          DEVD_SESSION_ID: "eng1",
        })
      ).code,
    ).toBe(1);
    expect((await t.cli(["next", "--clear", "--project", "p"], noKey)).code).toBe(1);
    expect(t.fake.calls).toEqual([]);
  });

  test("--clear needs no tracker key", async () => {
    const t = cardNextRig();
    t.session("tl1", "tl");
    await t.cli(["next", "A-1", "--project", "p"], tl);
    const res = await t.cli(["next", "--clear", "--project", "p"], { ...tl, DEVD_TEST_KEY: "" });
    expect(res.code).toBe(0);
    expect(t.pins()).toEqual([]);
  });

  test("a held card outside the pin list is not in the pick either", async () => {
    const t = cardNextRig();
    t.session("tl1", "tl");
    await t.cli(["next", "A-2", "--project", "p"], tl);
    t.session("eng1", "engineer", "w_A-3");
    const picked = await t.pick();
    expect(picked).not.toContain("A-3");
    expect(picked[0]).toBe("A-2");
  });

  test("an EM session finds its key in the poll env file", async () => {
    const t = cardNextRig();
    t.session("em1", "em");
    t.writePollEnv("DEVD_TEST_KEY=sekret\n");
    const env = {
      DEVD_SESSION_SECRET: "test-secret",
      DEVD_SESSION_ID: "em1",
      DEVD_ROLE: "em",
      DEVD_TEST_KEY: "",
    };
    expect((await t.cli(["next", "A-1", "--project", "p"], env)).code).toBe(0);
    expect(t.pins()).toEqual(["w_A-1"]);
  });

  test("a card closed through one project leaves the pin lists of other projects alone", async () => {
    const t = cardNextRig();
    t.session("tl1", "tl");
    await t.cli(["next", "B-1", "--project", "q"], tl);
    await t.cli(["next", "A-1", "--project", "p"], tl);
    expect(
      (
        await t.cli([
          "move",
          "A-1",
          "done",
          "--override",
          "--reason",
          "fixture closeout",
          "--project",
          "p",
        ])
      ).code,
    ).toBe(0);
    expect(t.pins("p")).toEqual([]);
    expect(t.pins("q")).toEqual(["w_B-1"]);
    expect(
      (
        await t.cli([
          "move",
          "w_B-1",
          "done",
          "--override",
          "--reason",
          "fixture closeout",
          "--project",
          "p",
        ])
      ).code,
    ).toBe(2);
    expect(t.pins("q")).toEqual(["w_B-1"]);
  });
});
