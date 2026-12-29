/**
 * A shell command that prints the session id of process `pid` (a shell word, such as `$$`).
 * `ps -o sess=` cannot be used: on macOS it prints 0 for every process, so two sessions would
 * look the same. `getsid` reads the real id on Linux and macOS alike.
 */
export const sessionIdOf = (pid: string): string =>
  `python3 -c 'import os, sys; print(os.getsid(int(sys.argv[1])))' ${pid}`;
