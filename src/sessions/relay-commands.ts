/**
 * The devd commands a sandboxed session may send through its local relay. Each entry is a
 * prefix of words. The relay runs only a command that starts with one entry, and it runs
 * the command outside the sandbox, so a command that runs a command line given by the
 * caller (`tap-junit`, `card reproduce`, `needs`, `owner-need`) is not here.
 */
const RELAY_COMMANDS: readonly (readonly string[])[] = [
  ["tell"],
  ["ask"],
  ["answer"],
  ["inbox"],
  ["ack"],
  ["messages"],
  ["waiting"],
  ["design"],
  ["events"],
  ["card", "show"],
  ["card", "list"],
  ["card", "comment"],
  ["card", "propose"],
  ["gap", "resource", "add"],
  ["verify"],
  ["review"],
  ["ship"],
  ["done"],
  ["stuck"],
  ["handoff"],
  ["followup", "add"],
  ["proof", "record"],
  ["staging", "receipt"],
];

/** True when `argv` starts with one of the `RELAY_COMMANDS`. */
export function isRelayCommand(argv: readonly string[]): boolean {
  return RELAY_COMMANDS.some((words) => words.every((word, i) => argv[i] === word));
}

/**
 * True when an argument names a folder for the command to use (`--repo`, `--cwd`). Git would
 * read the config of a folder that the session chose, so the relay refuses it everywhere.
 */
export function namesFolder(argv: readonly string[]): boolean {
  return argv.some((arg) => /^--(?:repo|cwd)(?:=|$)/.test(arg));
}
