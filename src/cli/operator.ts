import { join } from "node:path";
import { devdHome, loadConfig, standaloneInstall } from "../core/config.ts";
import { describeStoreError, Store } from "../core/store.ts";
import { callerOf } from "../messages/address.ts";
import { configSetWith } from "./config.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./deps.ts";
import { stopCommand } from "./sessions.ts";

const USAGE = `usage: devd operator on|off

  on   the session at em becomes the owner's chief of staff and the operator session at ops gets
       the machine traffic; each unread message and open ask stored for em that the routing rule
       sends to ops moves to ops
  off  every unread message and open ask stored for ops moves back to em

Only the owner runs it. It sets operator.enabled in the config; restart the two sessions after it.
`;

/** `devd operator on|off`: the owner switches the operator split and moves what waits. */
export async function operatorCommand(args: readonly string[], deps: CliDeps): Promise<number> {
  const [word, ...rest] = args;
  if ((word !== "on" && word !== "off") || rest.length > 0) {
    deps.err(USAGE);
    return EXIT_USAGE;
  }
  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  if (!config.ok) {
    deps.err("devd operator: the config could not be read\n");
    return EXIT_FAIL;
  }
  const opened = Store.openIn(home, config.value, deps.clock);
  if (!opened.ok) {
    deps.err(`devd operator: ${describeStoreError(opened.error)}\n`);
    return EXIT_FAIL;
  }
  const store = opened.value;
  let stopChief = false;
  try {
    const caller = callerOf(deps.env, store);
    if (!caller.ok || caller.value.kind !== "owner") {
      deps.err("devd operator: refused: only the owner may switch the operator\n");
      return EXIT_FAIL;
    }
    const set = await configSetWith(
      [{ key: "operator.enabled", target: "machine" }],
      ["set", "operator.enabled", word === "on" ? "true" : "false"],
      // `config set` takes a TL or EM role; the owner outranks both, so the write runs as the EM.
      { ...deps, env: { ...deps.env, DEVD_ROLE: "em" } },
    );
    if (set !== EXIT_OK) return set;
    store.setOperatorOn(word === "on");
    const moved = store.moveWaitingMessages(word);
    deps.out(
      word === "on"
        ? `operator on: moved ${moved} unread messages and open asks from em to ops; restart the sessions at em and ops\n`
        : `operator off: moved ${moved} unread messages and open asks from ops to em; restart the sessions at em and stop ops\n`,
    );
    // On a one-machine install the session at em is the chief of staff. Left running it would
    // become an EM again, while its rights limit ends and the tick sends it digest requests.
    const em = store.newestSessionNamed("em");
    stopChief =
      word === "off" && standaloneInstall(config.value) && em !== null && em.status !== "gone";
  } finally {
    store.close();
  }
  return stopChief ? await stopCommand(["em"], deps) : EXIT_OK;
}
