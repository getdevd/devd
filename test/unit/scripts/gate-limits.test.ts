/** scripts/gate-limits.ts on a temp repo: it picks the machine class for a core count. */
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gateLimits } from "../../../scripts/gate-limits.ts";
import { tempDir } from "../../helpers/tmp.ts";

const base = { lint: ["true"], test: ["true"], test_report: "junit.xml" };
const cls = (max_cores: number | undefined, unit_s: number) => ({
  ...(max_cores === undefined ? {} : { max_cores }),
  unit_s,
  integration_s: 10,
  total_s: 100,
  ceiling_s: 200,
});

function helper(cores: string, config?: unknown) {
  const repo = tempDir();
  if (config !== undefined) {
    mkdirSync(join(repo, ".devd"));
    writeFileSync(join(repo, ".devd/config.json"), JSON.stringify(config));
  }
  return gateLimits(Number(cores), repo, "");
}

const gate = (classes: unknown) => ({ ...base, verify: { gate: classes } });
const unit = (cores: string, classes: unknown) =>
  /UNIT_BUDGET_S=(\d+)/.exec(helper(cores, gate(classes)).out)?.[1];

describe("scripts/gate-limits.ts", () => {
  test("no config file, or no verify.gate, prints nothing and exits 0", () => {
    expect(helper("8")).toEqual({ code: 0, out: "", err: "" });
    expect(helper("8", base)).toEqual({ code: 0, out: "", err: "" });
  });

  test("prints the four assignments, one per line", () => {
    expect(helper("8", gate([cls(undefined, 7)])).out).toBe(
      "UNIT_BUDGET_S=7\nINTEGRATION_BUDGET_S=10\nTOTAL_BUDGET_S=100\nCEILING_S=200\n",
    );
  });

  test("a class with only ceiling_s, or only total_s, prints only that limit", () => {
    const only = (k: "total_s" | "ceiling_s") => {
      const { total_s: _t, ceiling_s: _c, ...rest } = cls(undefined, 7);
      return helper("8", gate([{ ...rest, [k]: 450 }])).out;
    };
    expect(only("ceiling_s")).toBe("UNIT_BUDGET_S=7\nINTEGRATION_BUDGET_S=10\nCEILING_S=450\n");
    expect(only("total_s")).toBe("UNIT_BUDGET_S=7\nINTEGRATION_BUDGET_S=10\nTOTAL_BUDGET_S=450\n");
  });

  test("the smallest class that fits is used, whatever the order in the file", () => {
    const orders = [
      [cls(2, 1), cls(4, 2), cls(undefined, 3)],
      [cls(undefined, 3), cls(4, 2), cls(2, 1)],
    ];
    for (const classes of orders) {
      expect([2, 3, 4, 8].map((c) => unit(String(c), classes))).toEqual(["1", "2", "2", "3"]);
    }
  });

  test("no class that fits and no catch-all is an error naming the cores", () => {
    const r = helper("6", gate([cls(2, 1), cls(4, 2)]));
    expect(r.code).toBe(2);
    expect(r.out).toBe("");
    expect(r.err).toContain("6 cores");
  });

  test("a config error exits 2 with the field path", () => {
    const r = helper("8", gate([cls(undefined, 1), { ...cls(4, 1), ceiling_s: 0 }]));
    expect(r.code).toBe(2);
    expect(r.err).toContain("verify.gate[1].ceiling_s");
  });

  test("each invalid class list exits 2 and names the field path", () => {
    const ok = { unit_s: 15, integration_s: 40, total_s: 60, ceiling_s: 70 };
    const bad: [unknown, string][] = [
      [[{ ...ok, unit_s: 30 }], "verify.gate[0].total_s"],
      [[{ ...ok, total_s: 80 }], "verify.gate[0].ceiling_s"],
      [[{ ...ok, ceiling_s: 50 }], "verify.gate[0].ceiling_s"],
      [[{ ...ok, ceiling_s: 0 }], "verify.gate[0].ceiling_s"],
      [
        [
          { ...ok, max_cores: 4 },
          { ...ok, max_cores: 4 },
        ],
        "verify.gate[1].max_cores",
      ],
      [[ok, ok], "verify.gate[1]"],
    ];
    for (const [classes, path] of bad) {
      const r = helper("8", gate(classes));
      expect({ code: r.code, out: r.out }).toEqual({ code: 2, out: "" });
      expect(r.err).toContain(path);
    }
  });
});
