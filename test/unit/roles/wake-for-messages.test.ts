/** The EM and TL role texts leave wake delivery to the tick: no waiter lifecycle. */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { writeRolePrompt } from "../../../src/sessions/roles.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { tempDir } from "../../helpers/tmp.ts";

const role = (name: string): string => readFileSync(join(REPO_ROOT, "roles", `${name}.md`), "utf8");
const START_OR_KILL = /\b(start|keep|launch|kill|pkill|clean)\b/i;

test("no EM or TL line tells the manager to start, keep or kill a devd inbox --wait waiter", () => {
  for (const name of ["em", "tl"]) {
    const lines = role(name).split("\n");
    expect(lines.filter((l) => /inbox\s+--wait/.test(l) && START_OR_KILL.test(l))).toEqual([]);
    expect(lines.filter((l) => /\bpkill\b/.test(l))).toEqual([]);
  }
});

test("the EM and TL prompts still say to run devd inbox and ack on a wake", () => {
  const dir = join(tempDir(), "roles");
  const names: Array<"em" | "tl"> = ["em", "tl"];
  for (const name of names) {
    const text = readFileSync(writeRolePrompt(dir, name), "utf8");
    expect(text).not.toMatch(/inbox\s+--wait/);
    if (name === "em") {
      expect(text).toContain("A wake is a hint: run `devd inbox`");
      expect(text).toContain("Ack a message first: run `devd ack <id>`");
    } else {
      expect(text).toContain("Treat a wake as a hint: run `devd inbox`");
      expect(text).toContain("then `devd ack <id>` before you act on each message");
    }
  }
});
