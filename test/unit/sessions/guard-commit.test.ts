import { describe, expect, test } from "bun:test";
import { type BashContext, checkBash } from "../../../src/sessions/guard.ts";

function ctx(over: Partial<BashContext> = {}): BashContext {
  return {
    role: "engineer",
    env: { HOME: "/home/u", PATH: "/usr/bin" },
    cwd: "/repo/.devd/worktrees/A-1",
    branches: async () => ({ current: "devd/A-1", default: "main" }),
    ...over,
  };
}

async function denied(command: string): Promise<boolean> {
  return !(await checkBash(command, ctx())).allow;
}

async function expectAllowed(commands: readonly string[]): Promise<void> {
  for (const command of commands)
    expect({ command, denied: await denied(command) }).toEqual({ command, denied: false });
}

async function expectDenied(commands: readonly string[]): Promise<void> {
  for (const command of commands)
    expect({ command, denied: await denied(command) }).toEqual({ command, denied: true });
}

describe("git commit in an Engineer session", () => {
  test("a commit is allowed, whatever its message", async () => {
    await expectAllowed([
      "git commit -m x",
      "git commit -m 'Add the greeting' -m 'The app greets by name.'",
      "git commit -am x",
      "git commit --message=x",
      "git commit -m 'x' -m 'Co-Authored-By: Someone <a@b.invalid>'",
      "git commit -F msg.txt",
      "git commit",
      "git commit --amend --no-edit",
      "git -c user.name=x commit -m x",
    ]);
  });

  test("--no-verify, core.hooksPath and push stay denied", async () => {
    await expectDenied([
      "git commit --no-verify -m x",
      "git commit -m x --no-verify",
      "git commit -nm x",
      "git -c core.hooksPath=/dev/null commit -m x",
      "git config core.hooksPath /elsewhere",
      "git push",
      "git push origin HEAD",
      "git merge origin/main && git push",
    ]);
  });

  test("a message that holds those tokens as plain text is not an option", async () => {
    await expectAllowed([
      "git commit -m 'Explain why --no-verify is refused'",
      'git commit -m "Stop writing core.hooksPath in the config"',
      "git commit -m '--no-verify'",
      "git commit -m x -m 'core.hooksPath is denied'",
      "git commit -am 'run git push --no-verify later'",
      "git commit --message='--no-verify'",
      "git commit --message '--no-verify'",
      "git commit -F --no-verify",
    ]);
  });

  test("an option after the message is still checked", async () => {
    await expectDenied([
      "git commit -m 'about --no-verify' --no-verify",
      "git commit -m x -n",
      "git commit -nm 'about core.hooksPath'",
    ]);
  });
});

describe("a git commit that is only text", () => {
  test("text inside a heredoc, a quote or a comment is not a command", async () => {
    await expectAllowed([
      "python3 - <<'EOF'\nprint(1)\ngit commit -m x\nEOF",
      "cat <<EOF\ngit commit -m x\nEOF",
      "cat <<-EOF\n\tgit commit -m x\n\tEOF",
      "echo 'git commit -m x'",
      'printf "%s" "git commit -m x"',
      "python3 -c 'import os; os.system(\"git commit\")'",
      "# git commit\nls",
      "ls # git commit",
      "python3 - <<'EOF'\ngit push\nEOF",
    ]);
  });

  test("a real command after a heredoc, a list, a pipe or a newline is still checked", async () => {
    await expectDenied([
      "true && git commit -m x --no-verify",
      "ls\ngit push",
      "ls; git push",
      "ls | git push",
      "cat <<'EOF'\nhello\nEOF\ngit push",
      "cat <<EOF\n$(git push)\nEOF",
      "cat <<EOF\n`git push`\nEOF",
      "bash <<'EOF'\ngit push\nEOF",
      "cat <<'EOF' | sh\ngit push\nEOF",
      "git commit -m x <<EOF && git push\nbody\nEOF",
    ]);
  });
});
