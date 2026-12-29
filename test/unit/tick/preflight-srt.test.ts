/** On macOS a standalone install runs the pre-start checks in `srt`; elsewhere nothing changes. */
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Config } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import * as preflight from "../../../src/tick/preflight.ts";
import { childEnv, realDeps, tool } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

const conf = (extra: Record<string, unknown>) => Config.parse(extra);

test("with no srt on PATH the run does not start and the error names srt", async () => {
  const r = rig({ platform: "darwin" });
  expect(await r.admits(cardText("test -f nope"))).toBe(false);
  expect(r.events("preflight.started")).toHaveLength(0);
  expect(String(r.events("tick.error")[0]?.data.error)).toContain("srt");
});

test("on linux the run goes through no srt, even with the sandbox setting", async () => {
  const r = rig({ platform: "linux" });
  await r.admits(cardText("test -f nope"));
  const dir = String(r.events("preflight.started")[0]?.data.dir);
  expect(readFileSync(join(dir, "run.sh"), "utf8")).not.toContain("srt");
  expect(existsSync(join(dir, "checkout"))).toBe(false);
});

test("only a standalone install sets the sandbox", () => {
  expect(typeof preflight.preflightSandbox).toBe("function");
  const sessions = { engineer: { allowed_hosts: ["h.example"] } };
  const ssh = { host: "h", user: "u", key: "/k" };
  expect(preflight.preflightSandbox(conf({ sessions }))).toEqual({
    sandbox: { allowedHosts: ["h.example"] },
  });
  expect(preflight.preflightSandbox(conf({}))).toEqual({ sandbox: { allowedHosts: [] } });
  expect(preflight.preflightSandbox(conf({ sessions, hq: ssh }))).toEqual({});
  expect(preflight.preflightSandbox(conf({ sessions, machines: { hq: { slots: 4 } } }))).toEqual(
    {},
  );
});

/** A card text with one `run:` command in each criterion. */
function cardText(...runs: string[]): string {
  return `## Acceptance criteria\n\n${runs
    .map((r, i) => `C${i + 1} | kind: pre-merge | run: \`${r}\` | assert: check ${i + 1}\n`)
    .join("\n")}`;
}

/** A pass with the sandbox setting on; PATH holds `sh` only, so no `srt` is found. */
function rig(opts: { readonly platform: "darwin" | "linux" }) {
  const home = tempDir();
  const bin = join(tempDir(), "bin");
  mkdirSync(bin, { recursive: true });
  symlinkSync(tool("sh"), join(bin, "sh"));
  const repo = tempDir();
  const clock = realDeps({}).clock;
  const store = Store.open(join(home, "devd.db"), clock);
  if (!store.ok) throw new Error("store");
  const seams =
    opts.platform === "linux"
      ? {
          platform: "linux",
          // The unit is not run: it ends at once, with the `done` mark of its folder.
          launch: (req: { args: readonly string[] }) => {
            writeFileSync(join(req.args.at(-1) ?? "", "done"), "");
            return true;
          },
          active: () => false,
        }
      : { platform: "darwin" };
  const ctx = {
    env: childEnv(home, { PATH: bin }),
    store: store.value,
    life: { clock },
    preflightSeams: seams,
    tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    failed: false,
    tally: {
      rows: 0,
      acted: 0,
      flags: 0,
      notices: 0,
      errors: 0,
      errorEvents: 0,
      unreachable: [],
      flagKeys: [],
    },
  };
  return {
    events: (kind: string) => store.value.eventsOfKind(kind),
    admits: (text: string) =>
      preflight.preflightAdmits(ctx, "p", repo, "MOX-9", text, 1, 0, 15_000, {
        kit: null,
        sandbox: { allowedHosts: [] },
      }),
  };
}
