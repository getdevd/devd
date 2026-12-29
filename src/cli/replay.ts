import { join } from "node:path";
import { describeConfigError, devdHome, loadConfig } from "../core/config.ts";
import { describeStoreError, Store } from "../core/store.ts";
import { parseSize, ReplaySetStore, selectReplaySet } from "../replay/set.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./deps.ts";

const USAGE = `usage: devd replay set create --name <name> --size <k>
       devd replay set show <name>

create freezes k replayable manifests of landed cards into a set that never changes.
`;

/** The value of `--flag v` or `--flag=v` in the args; undefined when the flag is not there. */
function flagValue(args: readonly string[], flag: string): string | undefined {
  for (const [i, a] of args.entries()) {
    if (a === flag) return args[i + 1] ?? "";
    if (a.startsWith(`${flag}=`)) return a.slice(flag.length + 1);
  }
  return undefined;
}

function create(args: readonly string[], deps: CliDeps): number {
  const extra = args.filter(
    (a, i) =>
      !/^--(name|size)(=|$)/.test(a) && !/^--(name|size)$/.test(args[i - 1] ?? "") && a !== "",
  );
  if (extra.length > 0) {
    deps.err(`devd replay: unexpected argument ${extra[0]}\n${USAGE}`);
    return EXIT_USAGE;
  }
  const name = flagValue(args, "--name");
  const sizeText = flagValue(args, "--size");
  if (name === undefined || name === "") {
    deps.err(`devd replay: create needs --name <name>\n${USAGE}`);
    return EXIT_USAGE;
  }
  if (sizeText === undefined) {
    deps.err(`devd replay: create needs --size <k>\n${USAGE}`);
    return EXIT_USAGE;
  }
  const size = parseSize(sizeText);
  if (size === null) {
    deps.err(`devd replay: --size must be a positive whole number, got "${sizeText}"\n`);
    return EXIT_USAGE;
  }
  const home = devdHome(deps.env);
  const sets = new ReplaySetStore(join(home, "replay-sets"));
  try {
    if (sets.get(name) !== null) {
      deps.err(`devd replay: replay set ${name} already exists\n`);
      return EXIT_FAIL;
    }
    const config = loadConfig(join(home, "config.json"));
    if (!config.ok) {
      deps.err(`${describeConfigError(config.error)}\n`);
      return EXIT_USAGE;
    }
    const store = Store.openIn(home, config.value, deps.clock);
    if (!store.ok) {
      deps.err(`devd replay: ${describeStoreError(store.error)}\n`);
      return EXIT_FAIL;
    }
    let candidates: ReturnType<Store["replayCandidates"]>;
    try {
      candidates = store.value.replayCandidates();
    } finally {
      store.value.close();
    }
    const pick = selectReplaySet(candidates, size);
    if (!pick.ok) {
      deps.err(`${pick.shortfall}\n`);
      return EXIT_FAIL;
    }
    sets.create(name, size, pick.chosen);
    deps.out(`${name}\n`);
    return EXIT_OK;
  } catch (e) {
    deps.err(`devd replay: ${e instanceof Error ? e.message : String(e)}\n`);
    return EXIT_FAIL;
  }
}

function show(args: readonly string[], deps: CliDeps): number {
  const [name, ...rest] = args;
  if (name === undefined || rest.length > 0) {
    deps.err(USAGE);
    return EXIT_USAGE;
  }
  try {
    const set = new ReplaySetStore(join(devdHome(deps.env), "replay-sets")).get(name);
    if (set === null) {
      deps.err(`devd replay: replay set ${name} not found\n`);
      return EXIT_FAIL;
    }
    deps.out(
      `${[
        `${set.name}  size ${set.size}`,
        `rule: ${set.rule}`,
        ...set.items.map((m) => `${m.manifest_id}  ${m.card_class}  landed ${m.landed_at}`),
      ].join("\n")}\n`,
    );
    return EXIT_OK;
  } catch (e) {
    deps.err(`devd replay: ${e instanceof Error ? e.message : String(e)}\n`);
    return EXIT_FAIL;
  }
}

/** `devd replay set create|show`: replay sets frozen by a deterministic rule. */
export function replayCommand(args: readonly string[], deps: CliDeps): number {
  const [group, action, ...rest] = args;
  if (group === "set" && action === "create") return create(rest, deps);
  if (group === "set" && action === "show") return show(rest, deps);
  deps.err(USAGE);
  return EXIT_USAGE;
}
