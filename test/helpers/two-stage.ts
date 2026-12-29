import { join } from "node:path";
import type { CliDeps } from "../../src/cli/deps.ts";
import * as router from "../../src/cli/router.ts";
import { devdHome } from "../../src/core/config.ts";
import { Store } from "../../src/core/store.ts";
import { exec } from "./cli.ts";
import { childEnv } from "./env.ts";
import { storeReview } from "./ship-repo.ts";

function flagValue(args: readonly string[], flag: string): string | undefined {
  const at = args.indexOf(flag);
  return at < 0 ? undefined : args[at + 1];
}

/** The base commit and tree id that `devd verify` keys its result by. */
async function keyOf(deps: CliDeps, args: readonly string[]) {
  const git = async (...a: string[]) => {
    const res = await exec({
      cmd: "git",
      args: a,
      purpose: "test: key",
      timeoutMs: 60_000,
      cwd: deps.cwd,
      env: childEnv(deps.env.HOME ?? ""),
    });
    return res.stdout.trim();
  };
  const flag = flagValue(args, "--base");
  const base =
    flag === undefined
      ? await git("merge-base", "HEAD", "main")
      : await git("rev-parse", `${flag}^{commit}`);
  return { base, tree: await git("rev-parse", "HEAD^{tree}") };
}

/** Records a PASS review for the key in the local store. */
async function seedReview(deps: CliDeps, card: string, key: { base: string; tree: string }) {
  const store = Store.open(join(devdHome(deps.env), "devd.db"), deps.clock);
  if (!store.ok) throw new Error(store.error.kind);
  try {
    storeReview(store.value, card, key, "PASS");
  } finally {
    store.value.close();
  }
}

/**
 * Runs `devd verify` as the two stages do: stage 1, then, after a stage 1 PASS and a seeded
 * review PASS, stage 2. Tests of the old single-stage verify read the result of the last
 * stage that ran. Stage 1 output is shown only when it fails (and its stderr, which holds
 * the gate notices), so a PASS reads like the stage 2 output.
 */
export async function bothStages(args: readonly string[], deps: CliDeps): Promise<number> {
  const buffered: Array<{ stream: "out" | "err"; text: string }> = [];
  const quiet: CliDeps = {
    ...deps,
    out: (text) => buffered.push({ stream: "out", text }),
    err: (text) => buffered.push({ stream: "err", text }),
  };
  const code = await router.main(args, quiet);
  const shown = code === 0 ? buffered.filter((b) => b.stream === "err") : buffered;
  for (const b of shown) (b.stream === "out" ? deps.out : deps.err)(b.text);
  if (code !== 0) return code;
  const card = flagValue(args, "--card") ?? "";
  await seedReview(deps, card, await keyOf(deps, args));
  const base = flagValue(args, "--base");
  const rest = base === undefined ? [] : ["--base", base];
  return router.main(["verify", "--full", "--card", card, ...rest], deps);
}
