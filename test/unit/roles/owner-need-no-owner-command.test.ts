import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";

/** The owner never runs a devd command: no role text and no message to the owner says so. */
const TELLS_COMMAND = /\b[Rr]un\b[^\n.]{0,40}`?devd [a-z]/;
const TO_OWNER = /to: "owner"|"tell",\s*"owner"/g;
const WINDOW = 900;

describe("owner need without an owner command", () => {
  test("no message that devd sends to the owner tells the owner to run a devd command", () => {
    const files = readdirSync("src", { recursive: true, encoding: "utf8" })
      .filter((f) => f.endsWith(".ts"))
      .map((f) => `src/${f}`);
    const found: string[] = [];
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      for (const m of text.matchAll(TO_OWNER)) {
        const near = text.slice(m.index, m.index + WINDOW);
        if (TELLS_COMMAND.test(near)) found.push(file);
      }
    }
    expect(found).toEqual([]);
  });

  test("the backlog text of the owner push holds no command", () => {
    expect(readFileSync("src/poll/owner-push.ts", "utf8")).not.toMatch(TELLS_COMMAND);
  });
});
