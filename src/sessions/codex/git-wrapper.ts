import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { err, ok, type Result } from "../../core/result.ts";

function shellWord(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/** Adds private staging only to Git commands resolved within the assigned checkout. */
export async function writeCodexGitWrapper(
  bin: string,
  git: string,
  worktree: string,
  directory: string,
): Promise<Result<void, string>> {
  const wrapper = `#!/bin/sh
real_git=${shellWord(git)}
physical_root=$(cd -- ${shellWord(worktree)} && pwd -P) || exit 1

inside_assignment() (
  # Handle Git's leading -C options in order, without changing the command's own arguments.
  while [ "$#" -gt 0 ]; do
    case "$1" in
      -C) [ "$#" -ge 2 ] || exit 1
          [ -z "$2" ] || cd -- "$2" || exit 1
          shift 2 ;;
      -c|--config-env) [ "$#" -ge 2 ] || exit 1; shift 2 ;;
      --config-env=*|--no-pager|--paginate|--no-optional-locks|--literal-pathspecs|--no-replace-objects) shift ;;
      -*) exit 2 ;;
      *) break ;;
    esac
  done
  root=$("$real_git" rev-parse --show-toplevel 2>/dev/null) || exit 1
  [ "$(cd -- "$root" && pwd -P)" = "$physical_root" ]
)
if inside_assignment "$@"; then
  unset GIT_INDEX_FILE GIT_COMMON_DIR GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES
  GIT_DIR=${shellWord(directory)}
  GIT_WORK_TREE=$physical_root
  export GIT_DIR GIT_WORK_TREE
elif [ "$?" -eq 2 ] && [ "$("$real_git" rev-parse --show-toplevel 2>/dev/null)" = "$physical_root" ]; then
  printf '%s\n' 'Unsupported Git global option in the Codex assignment' >&2
  exit 2
fi
exec "$real_git" "$@"
`;
  try {
    await mkdir(bin, { recursive: true, mode: 0o700 });
    await writeFile(join(bin, "git"), wrapper, { mode: 0o700 });
    return ok(undefined);
  } catch (cause) {
    return err(`cannot write the Codex Git wrapper: ${String(cause)}`);
  }
}
