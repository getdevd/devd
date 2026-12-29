import { Database } from "bun:sqlite";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { engineerRepo } from "../../helpers/engineer-repo.ts";

setDefaultTimeout(90_000);

describe("an Engineer's first message", () => {
  test("uses the card text validated before admission rather than a later tracker read", async () => {
    const t = await engineerRepo();
    const read = t.tracker.card.bind(t.tracker);
    let reads = 0;
    t.tracker.card = async (id) => {
      const result = await read(id);
      reads++;
      return result.ok && reads > 1
        ? {
            ok: true,
            value: {
              ...result.value,
              title: "Unreviewed replacement",
              description: "Different unreviewed text",
            },
          }
        : result;
    };
    await t.spawn("A-1");
    const message = t.runner.specs[0]?.firstMessage ?? "";
    expect(message).toContain("Greet the user");
    expect(message).toContain("The app greets the user by name.");
    expect(message).not.toContain("Unreviewed replacement");
    expect(message).not.toContain("Different unreviewed text");
  });
  test("holds the card id, title and description, after the first line", async () => {
    const t = await engineerRepo();
    await t.spawn("A-1");
    const message = t.runner.specs[0]?.firstMessage ?? "";
    expect(message.startsWith("Start work on card A-1.\n")).toBe(true);
    expect(message).toContain("A-1");
    expect(message).toContain("Greet the user");
    expect(message).toContain("The app greets the user by name.");
    expect(message).not.toContain("sentinel-value-one");
  });

  test("a tracker error with no cached reviewed text refuses the spawn", async () => {
    const t = await engineerRepo();
    // No reviewed text is cached: the card has neither a stored text nor a stored state.
    const raw = new Database(t.dbPath);
    raw.run("DELETE FROM card_texts WHERE card_id = 'A-1'");
    raw.run("DELETE FROM card_state WHERE card_id = 'A-1'");
    raw.close();
    t.tracker.failOps.add("card");
    const spawned = await t.cli(["spawn", "engineer", "--card", "A-1"]);
    expect(spawned.code).toBe(1);
    expect(spawned.err).toContain("has no passed spec review");
    expect(t.runner.specs).toHaveLength(0);
    expect(t.db((s) => s.runningSessions())).toEqual([]);
  });
});
