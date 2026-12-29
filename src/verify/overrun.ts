import { readFileSync } from "node:fs";
import { join } from "node:path";

/** Where the test command writes its overrun lines, relative to the worktree root. */
export const OVERRUN_FILE = join(".devd", "test-overrun.tsv");

/** The environment variable that tells the gate where to write them. */
export const OVERRUN_ENV = "DEVD_TEST_OVERRUN_FILE";

export type Overrun = { readonly name: string; readonly seconds: string; readonly budget: string };

/** The valid `name<TAB>seconds<TAB>budget` lines of the file. Empty when it has none or is absent. */
export function readOverruns(path: string): Overrun[] {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return [];
  }
  const out: Overrun[] = [];
  for (const line of text.split("\n")) {
    const [name, seconds, budget, ...rest] = line.trim().split("\t");
    if (name === undefined || seconds === undefined || budget === undefined || rest.length > 0) {
      continue;
    }
    if (
      name === "" ||
      !/^[0-9]+(\.[0-9]+)?$/.test(seconds) ||
      !/^[0-9]+(\.[0-9]+)?$/.test(budget)
    ) {
      continue;
    }
    out.push({ name, seconds, budget });
  }
  return out;
}
