import { describe, expect, test } from "bun:test";
import { mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import type { SessionRole } from "../../../src/core/store.ts";
import { type BashContext, checkBash, checkEdit } from "../../../src/sessions/guard.ts";
import { tempDir } from "../../helpers/tmp.ts";

function ctx(over: Partial<BashContext> = {}): BashContext {
  return {
    role: "engineer",
    env: { HOME: "/home/u", PATH: "/usr/bin", WORK: "/scratch/work" },
    cwd: "/repo/.devd/worktrees/A-1",
    branches: async () => ({ current: "devd/A-1", default: "main" }),
    ...over,
  };
}

async function denied(command: string, over: Partial<BashContext> = {}): Promise<boolean> {
  return !(await checkBash(command, ctx(over))).allow;
}

describe("a self-matching pkill -f", () => {
  const P = '"devd verify --card MOX-1"';
  test("is denied with the bracket form, for every role", async () => {
    const roles: SessionRole[] = ["engineer", "tl", "em", "groomer"];
    for (const role of roles) {
      for (const command of [
        `pkill -f ${P}`,
        `pkill -9 -f ${P}`,
        `pkill --full ${P}`,
        `pkill -9f ${P}`,
        `echo a | pkill -f ${P}`,
        `true && pkill -f ${P}`,
        `sh -c 'pkill -f ${P}'`,
      ]) {
        const decision = await checkBash(command, ctx({ role }));
        expect({ role, command, allow: decision.allow }).toEqual({ role, command, allow: false });
        if (!decision.allow) expect(decision.reason).toContain("[d]evd");
      }
    }
  });

  test("is allowed in the bracket form, without -f, or with an invalid regex", async () => {
    expect(await denied("pkill -f '[d]evd verify --card MOX-1'")).toBe(false);
    expect(await denied("pkill -x name")).toBe(false);
    expect(await denied("pkill -f '('")).toBe(false);
  });

  test("is denied past no-value switches, POSIX classes, an empty pattern and a variable", async () => {
    for (const command of [
      `pkill -n -f ${P}`,
      `pkill -o -f ${P}`,
      `pkill -c -f ${P}`,
      `pkill -f 'pkill[[:space:]]-f'`,
      `pkill -f 'pkill[[. .]]-f'`,
      `pkill -f ''`,
      `pkill -f '[[.Ā.]]'`,
      `pkill -f 'pki[[=l=]][[=l=]]'`,
      "pkill\t-f 'pkill[[.\t.]]-f'",
      `PAT='devd verify'; pkill -f "$PAT"`,
    ]) {
      expect({ command, denied: await denied(command) }).toEqual({ command, denied: true });
    }
  });

  test("is not looked for in a command with no pkill", async () => {
    expect(await denied("echo devd verify --card MOX-1")).toBe(false);
  });
});

describe("git for the TL", () => {
  test("every git call is denied, with the devd commands to use", async () => {
    for (const command of [
      "git status",
      "git commit -m x",
      "git checkout main",
      "git reset --hard",
      "FOO=1 git status",
      "env -u X git diff",
      "/usr/bin/git status",
      'bash -c "git status"',
      "echo $(git rev-parse HEAD)",
      "git --version",
    ]) {
      const decision = await checkBash(command, ctx({ role: "tl" }));
      expect({ command, allow: decision.allow }).toEqual({ command, allow: false });
      if (!decision.allow) {
        expect(decision.reason).toContain("devd sessions");
        expect(decision.reason).toContain("devd card show");
        expect(decision.reason).toContain("devd messages");
      }
    }
  });

  test("git log is allowed, with options", async () => {
    for (const command of [
      "git log --format=%h -4 -- path/to/file",
      "cd x && git log --oneline",
      "/usr/bin/git log",
      "git log -- core.hooksPath",
      'f="a b"; git log -- "$f"',
      "git log -- --outp",
    ])
      expect({ command, denied: await denied(command, { role: "tl" }) }).toEqual({
        command,
        denied: false,
      });
  });

  test("git log with a config, an output file, a helper path or a chained write is denied", async () => {
    for (const command of [
      "git log -c core.pager=x",
      "git log --output=/out/x",
      "git log --output /out/x",
      "git log --outp=/out/x",
      "o=--output; git log $o=/out/x",
      "o='--oneline --output=/out/x'; git log $o",
      "IFS=,; o='--stat,--output=/out/x'; git log $o",
      "git log $(echo --output=/out/x)",
      "git log --exec-path=/out",
      "git --exec-path=/out log",
      "git -c core.pager=x log",
      "git log; git commit -m x",
      "git log && git reset --hard",
      "git log | git commit -F -",
    ])
      expect({ command, denied: await denied(command, { role: "tl" }) }).toEqual({
        command,
        denied: true,
      });
  });

  test("devd commands and text that only names git are allowed", async () => {
    for (const command of [
      "devd sessions --json",
      "devd card show MOX-1 --project p",
      'devd card comment MOX-1 "git status"',
      "echo git",
      "ls && devd inbox",
    ])
      expect({ command, denied: await denied(command, { role: "tl" }) }).toEqual({
        command,
        denied: false,
      });
  });

  test("the Engineer and the EM keep git; git push is denied for every role", async () => {
    for (const role of ["engineer", "em"] satisfies SessionRole[]) {
      for (const command of ["git status", "cd x && git log"])
        expect({ role, command, denied: await denied(command, { role }) }).toEqual({
          role,
          command,
          denied: false,
        });
    }
    for (const role of ["tl", "engineer", "em"] satisfies SessionRole[])
      expect({ role, denied: await denied("git push", { role }) }).toEqual({ role, denied: true });
  });
});

describe("pre-bash deny list", () => {
  test("allowed commands run", async () => {
    for (const command of [
      "git status",
      "git diff --stat && git log --oneline -5",
      "bun test",
      "git config --get core.hooksPath",
      "rm -rf $WORK/build",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a shell command, not a template
      'rm -f "${HOME}/x"',
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a shell command, not a template
      "rm -f ${MISSING:?}/x",
      "OUT=/scratch/o; rm -f $OUT",
      "export OUT=/scratch/o && rm -f $OUT",
      "git --version",
      "for f in a b; do rm -f $f; done",
      "gh pr view 12",
      "git merge origin/main",
      "echo 'git push' > notes.txt",
      "rm -f '$UNSET_BUT_QUOTED'",
    ])
      expect({ command, denied: await denied(command) }).toEqual({ command, denied: false });
  });

  test("each action on the deny list is denied, with a reason", async () => {
    for (const command of [
      "git push",
      "git push origin HEAD:main",
      "git -C /elsewhere push",
      "FOO=1 git push --force",
      "cd x && git push",
      "true; git push",
      "echo $(git push)",
      'bash -c "git push origin main"',
      "sh -lc 'git push'",
      "env -u X git push",
      "sudo git push",
      "gh pr create --fill",
      "gh pr merge 12 --squash",
      "git push --no-verify",
      "git config core.hooksPath /scratch/hooks",
      "git -c core.hooksPath=/dev/null status",
      "git config --global core.HooksPath x",
      "rm -rf $UNSET_DIR/",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a shell command, not a template
      'rm -rf "${UNSET_DIR}"/*',
      "rm -rf $EMPTY/x",
    ]) {
      const decision = await checkBash(command, ctx({ env: { ...ctx().env, EMPTY: "" } }));
      expect({ command, allow: decision.allow }).toEqual({ command, allow: false });
      if (!decision.allow) expect(decision.reason.length).toBeGreaterThan(0);
    }
  });

  test("gh options that carry a value before the subcommand still deny pr create and pr merge", async () => {
    for (const command of [
      "gh -R owner/repo pr create --fill",
      "gh --repo owner/repo pr merge 1",
      "gh --repo=owner/repo pr create",
      "gh pr -R owner/repo create",
      "gh pr --repo owner/repo merge 1 --squash",
    ])
      expect({ command, denied: await denied(command) }).toEqual({ command, denied: true });
    expect(await denied("gh -R owner/repo pr view 1")).toBe(false);
  });

  test("git options that carry a value, attached or not, still deny", async () => {
    for (const command of [
      "git -c k=v push",
      "git -ck=v push",
      "git -C dir push",
      "git -Cdir push",
      "git --git-dir=x push",
      "git --git-dir x push",
      "git --work-tree=x --git-dir=y push",
      "git -c user.name=x -C dir push",
      "git -ccore.hooksPath=/dev/null status",
    ])
      expect({ command, denied: await denied(command) }).toEqual({ command, denied: true });
  });

  test("an executable word that cannot be resolved is denied, with that reason", async () => {
    for (const command of [
      "$p push",
      '"$g" commit',
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a shell command, not a template
      "${g} status",
      "$(echo git) push",
      "`echo git` push",
      "x$p status",
    ]) {
      const decision = await checkBash(command, ctx());
      expect({ command, allow: decision.allow }).toEqual({ command, allow: false });
      if (!decision.allow) expect(decision.reason).toContain("cannot be determined");
    }
    // A variable that resolves is checked as what it names.
    expect(await denied("g=git; $g push")).toBe(true);
    expect(await denied("g=git; $g status")).toBe(false);
    expect(await denied("$HOME/bin/tool run")).toBe(false);
  });

  test("rm: assignments count in execution order, with their values", async () => {
    // A later assignment does not protect an earlier use.
    expect(await denied("rm -rf $X/build; X=/scratch/x")).toBe(true);
    // An empty assignment does not protect.
    expect(await denied("X=; rm -rf $X/build")).toBe(true);
    expect(await denied('X=""; rm -rf "$X"/build')).toBe(true);
    // A value that is not a literal is unknown, so it does not protect.
    expect(await denied("X=$(pwd); rm -rf $X/build")).toBe(true);
    // A prefix assignment applies to the command's environment, not to its own words.
    expect(await denied("X=/scratch/x rm -rf $X/build")).toBe(true);
    // An assignment in a subshell does not reach the parent.
    expect(await denied("bash -c 'X=/scratch/x'; rm -rf $X/build")).toBe(true);
    // A re-assignment to empty undoes an earlier one.
    expect(await denied("X=/scratch/x; X=; rm -rf $X/build")).toBe(true);
    // A prior non-empty literal assignment protects; so does ${v:?}.
    expect(await denied("X=/scratch/x; rm -rf $X/build")).toBe(false);
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a shell command, not a template
    expect(await denied("rm -rf ${X:?}/build")).toBe(false);
  });

  test("rm: plus, minus and assign expansions are not a guard", async () => {
    for (const command of [
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a shell command, not a template
      "rm -rf ${X:+$X/}build",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a shell command, not a template
      "rm -rf /scratch/${X+x}",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a shell command, not a template
      "rm -f ${MISSING:-/scratch/fallback}",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a shell command, not a template
      "rm -f ${MISSING:=/scratch/fallback}",
    ])
      expect({ command, denied: await denied(command) }).toEqual({ command, denied: true });
  });

  test("rm: a plus-expansion is safe only when its replacement is a non-empty literal", async () => {
    const env = { ...ctx().env, V: "/x" };
    for (const command of [
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a shell command, not a template
      "v=/x; rm -rf ${v:+$u}/y",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a shell command, not a template
      "rm -rf ${V:+$u}/y",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a shell command, not a template
      "rm -rf ${V+$u}/y",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a shell command, not a template
      'rm -rf ${V+""}/y',
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a shell command, not a template
      'rm -rf ${V:+""}/y',
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a shell command, not a template
      "rm -rf ${V+''}/y",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a shell command, not a template
      "rm -rf ${V:+''}/y",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a shell command, not a template
      "rm -rf ${V:+\\x}/y",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a shell command, not a template
      "rm -rf ${V:-}/y",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a shell command, not a template
      "rm -rf ${V-}/y",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a shell command, not a template
      'rm -rf "${V:+${u}}"/y',
    ])
      expect({ command, denied: await denied(command, { env }) }).toEqual({
        command,
        denied: true,
      });
    // A non-empty literal replacement with no expansion in it is safe while V is set.
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a shell command, not a template
    expect(await denied("v=/x; rm -rf ${v:+/scratch/a}/y")).toBe(false);
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a shell command, not a template
    expect(await denied("rm -rf ${V:+/scratch/a}/y", { env })).toBe(false);
    // With V unset, the plus-expansion is empty, so V still has to be safe.
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a shell command, not a template
    expect(await denied("rm -rf ${W:+/scratch/a}/y", { env })).toBe(true);
  });

  test("rm: eval runs in the calling scope; a substitution or subshell starts from the parent's values", async () => {
    // The session has a non-empty x, so ignoring the empty assignment would allow these.
    const env = { ...ctx().env, x: "/safe" };
    const deniedHere = (command: string) => denied(command, { env });
    expect(await deniedHere("x=; eval 'rm -rf $x/'")).toBe(true);
    expect(await deniedHere('x=; echo "$(rm -rf $x/)"')).toBe(true);
    expect(await deniedHere("x=; echo $(rm -rf $x/)")).toBe(true);
    expect(await deniedHere("x=; (rm -rf $x/)")).toBe(true);
    // An assignment inside a substitution or subshell does not reach the parent.
    expect(await denied("echo $(y=/a); rm -rf $y/")).toBe(true);
    expect(await denied("(y=/a); rm -rf $y/")).toBe(true);
    // An assignment made through eval does.
    expect(await denied("eval 'y=/a'; rm -rf $y/")).toBe(false);
    // A child shell does not see the parent's unexported values.
    expect(await denied("y=/a; bash -c 'rm -rf $y/'")).toBe(true);
    // The parent's values reach a substitution.
    expect(await denied("y=/a; echo $(rm -rf $y/z)")).toBe(false);
  });

  test("git commit is allowed for the EM and the Engineer, not the TL; --no-verify and push are denied for every role", async () => {
    const roles: SessionRole[] = ["em", "tl", "engineer"];
    for (const role of roles) {
      expect(await denied("git commit -m x", { role })).toBe(role === "tl");
      expect(await denied("git commit --no-verify -m x", { role })).toBe(true);
      expect(await denied("git commit -nm x", { role })).toBe(true);
      expect(await denied("git push", { role })).toBe(true);
    }
  });

  test("a signing key that ends in m or F is not a message option, so a later --no-verify is still seen", async () => {
    expect(await denied("git commit -Sm --no-verify -m x")).toBe(true);
    expect(await denied("git commit -SF --no-verify -m x")).toBe(true);
    expect(await denied("git commit -uall -m x")).toBe(false);
    expect(await denied("git commit -m x -S")).toBe(false);
  });

  test("an unquoted here-document that a shell reads is inspected for its plain commands", async () => {
    expect(await denied("bash <<EOF\ngit commit --no-verify -m x\nEOF")).toBe(true);
    expect(await denied("bash <<'EOF'\ngit commit --no-verify -m x\nEOF")).toBe(true);
    expect(await denied("sh -s <<EOF\ngit push\nEOF")).toBe(true);
    expect(await denied("python3 - <<EOF\ngit commit --no-verify -m x\nEOF")).toBe(false);
    expect(await denied("cat <<EOF\ngit push\nEOF")).toBe(false);
  });

  test("literal here-documents stay data beside unrelated shell commands", async () => {
    expect(await denied("cat > f.ts <<'EOF'\ngit push\nEOF\nbash scripts/lint.sh")).toBe(false);
    expect(await denied("cat > x.sh <<'EOF'\ngit push\nEOF\nbash other.sh")).toBe(false);
    expect(await denied("cat <<'EOF' || sh -c true\ngit push\nEOF")).toBe(false);
  });

  test("here-documents consumed by a shell remain inspected", async () => {
    expect(await denied("cat <<'EOF' | sh\ngit push\nEOF")).toBe(true);
    expect(await denied("cat <<'EOF' |\ngit push\nEOF\nsh")).toBe(true);
    expect(await denied("cat <<'EOF' | cat | bash\ngit push\nEOF")).toBe(true);
    expect(await denied("cat > ./x.sh <<'EOF'\ngit push\nEOF\nbash x.sh")).toBe(true);
    expect(await denied("cat <<'EOF' | (bash)\ngit push\nEOF")).toBe(true);
    expect(await denied("cat > x.sh <<'EOF'\ngit push\nEOF\n(bash x.sh)")).toBe(true);
    expect(await denied("cat <<EOF |\ngit push $(true)\nEOF\nsh")).toBe(true);
    expect(await denied("cat <<'EOF' | (cat) | sh\ngit push\nEOF")).toBe(true);
    expect(await denied("cat <<'EOF' | { cat; } | sh\ngit push\nEOF")).toBe(true);
    expect(await denied("cat > x.sh <<'EOF'\ngit push\nEOF\nbash -o pipefail x.sh")).toBe(true);
    expect(await denied("bash -c \"$(cat <<'EOF'\ngit push\nEOF\n)\"")).toBe(true);
    expect(await denied("cat > x.sh <<'EOF'\ngit push\nEOF\n(cd d && bash x.sh)")).toBe(true);
    expect(await denied("cat > x.sh <<'EOF'\ngit push\nEOF\nsh -c 'bash x.sh'")).toBe(true);
    expect(await denied("cat > x.sh <<'EOF'\ngit push\nEOF\neval bash x.sh")).toBe(true);
    expect(await denied("cat <<'EOF' | (cd d; sh)\ngit push\nEOF")).toBe(true);
    expect(await denied("bash <(cat <<'EOF'\ngit push\nEOF\n)")).toBe(true);
    expect(await denied("cat <<'EOF' | { cd d; sh; }\ngit push\nEOF")).toBe(true);
    expect(await denied("{ cat > f.ts <<'EOF'\ngit push\nEOF\nbash scripts/lint.sh; }")).toBe(
      false,
    );
    expect(await denied("{ cat <<'EOF'\ngit push\nEOF\n} | sh")).toBe(true);
    expect(await denied("(cat <<'EOF'\ngit push\nEOF\n) | bash")).toBe(true);
    expect(await denied("echo \"$(cat <<'EOF'\ngit push\nEOF\n)\" | sh")).toBe(true);
    expect(await denied("cat <<'EOF' | tee x.sh\ngit push\nEOF\nbash x.sh")).toBe(true);
    expect(await denied("cat > x.sh <<'EOF'\ngit push\nEOF\ncat x.sh | sh")).toBe(true);
    expect(await denied("cat > x.sh <<'EOF'\ngit push\nEOF\nF=x.sh; bash \"$F\"")).toBe(true);
    expect(await denied("cat > x.sh <<'EOF'\ngit push\nEOF\nsh -c \"$(cat x.sh)\"")).toBe(true);
    expect(await denied("cat > x.sh <<'EOF'\ngit push\nEOF\nbash -s < x.sh")).toBe(true);
    expect(await denied("cat <<'EOF' | bash -o pipefail\ngit push\nEOF")).toBe(true);
    expect(await denied("cat <<'EOF' | bash -s foo\ngit push\nEOF")).toBe(true);
    expect(await denied("bash -O extglob <<'EOF'\ngit push\nEOF")).toBe(true);
    expect(await denied("cat > x.sh <<'EOF'\ngit push\nEOF\nbash x?sh")).toBe(true);
    expect(await denied("cat > d/x.sh <<'EOF'\ngit push\nEOF\ncd d && bash x.sh")).toBe(true);
    expect(
      await denied("cat > f.ts <<'EOF'\ngit push\nEOF\nbun test 2>&1; bash scripts/lint.sh 2>&1"),
    ).toBe(false);
    expect(await denied("cat <<'EOF' | bash /dev/stdin\ngit push\nEOF")).toBe(true);
    expect(await denied(">x.sh cat <<'EOF'\ngit push\nEOF\nbash x.sh")).toBe(true);
    expect(await denied("cat <<'EOF' | dd of=x.sh\ngit push\nEOF\nbash x.sh")).toBe(true);
    expect(await denied("cat <<'EOF' | bash -c 'eval \"$(cat)\"'\ngit push\nEOF")).toBe(true);
    expect(await denied("cat <<'EOF' | bash -c '. /dev/stdin'\ngit push\nEOF")).toBe(true);
    expect(await denied("cat > x.sh <<'EOF'\ngit push\nEOF\nbash {x.sh,}")).toBe(true);
    expect(await denied("cat > x.sh <<'EOF'\ngit push\nEOF\nbash x.s{h,}")).toBe(true);
    expect(await denied("cat > X.sh <<'EOF'\ngit push\nEOF\nbash x.sh")).toBe(true);
    expect(await denied("cat <<'EOF' | bash 2>/dev/null\ngit push\nEOF")).toBe(true);
    expect(await denied("cat <<'EOF' | sh > out.log\ngit push\nEOF")).toBe(true);
    expect(await denied("cat <<'EOF' | bash 2>&1\ngit push\nEOF")).toBe(true);
    expect(await denied("cat > x.sh <<'EOF'\ngit push\nEOF\nbash 0<x.sh")).toBe(true);
    expect(
      await denied("cat > f.ts <<'EOF'\ngit push\nEOF\nbash scripts/lint.sh > out.log 2>&1"),
    ).toBe(false);
    expect(await denied("cat <<EOF\n$(git push)\nEOF")).toBe(true);
  });

  test("a merge into the default branch is denied; a merge into a card branch is not", async () => {
    const onMain = async () => ({ current: "main", default: "main" });
    expect(await denied("git merge devd/A-1", { branches: onMain })).toBe(true);
    expect(await denied("git merge devd/A-1 2>&1", { branches: onMain })).toBe(true);
    expect(await denied("git merge devd/A-1 2>&1")).toBe(false);
    expect(await denied("git merge devd/A-1")).toBe(false);
    expect(await denied("git checkout main && git merge devd/A-1")).toBe(true);
    expect(await denied("git switch main; git merge --ff-only devd/A-1")).toBe(true);
    const seen: string[] = [];
    await checkBash("git -C ../main merge x", {
      ...ctx(),
      branches: async (dir) => {
        seen.push(dir);
        return { current: "x", default: "main" };
      },
    });
    expect(seen).toEqual(["/repo/.devd/worktrees/main"]);
  });

  test("the branch is read only when the command merges", async () => {
    let reads = 0;
    await checkBash("git status && bun test", {
      ...ctx(),
      branches: async () => {
        reads++;
        return { current: "main", default: "main" };
      },
    });
    expect(reads).toBe(0);
  });
});

describe("pre-edit write boundary", () => {
  test("an Engineer may edit inside its worktree and nowhere else", () => {
    const root = tempDir();
    const wt = join(root, "repo", ".devd", "worktrees", "A-1");
    mkdirSync(join(wt, "src"), { recursive: true });
    mkdirSync(join(root, "repo", ".devd", "worktrees", "A-10"), { recursive: true });
    symlinkSync(join(root, "repo"), join(wt, "escape"));
    const edit = (path: string) => checkEdit(path, { role: "engineer", cwd: wt, worktree: wt });
    expect(edit(join(wt, "src", "a.ts")).allow).toBe(true);
    expect(edit(join(wt, "new-dir", "b.ts")).allow).toBe(true);
    expect(edit("src/c.ts").allow).toBe(true);
    expect(edit(join(root, "repo", "src", "a.ts")).allow).toBe(false);
    expect(edit(join(root, "repo", ".devd", "worktrees", "A-10", "a.ts")).allow).toBe(false);
    expect(edit(join(wt, "..", "A-10", "a.ts")).allow).toBe(false);
    expect(edit(join(wt, "escape", "src", "a.ts")).allow).toBe(false);
    expect(edit("/etc/passwd").allow).toBe(false);
  });

  test("with no list of roots the deny text names the one worktree, also for a path with a colon", () => {
    const root = tempDir();
    const wt = join(root, "re:po", "A-1");
    mkdirSync(wt, { recursive: true });
    const outside = join(root, "re:po", "x.ts");
    for (const worktrees of [undefined]) {
      const res = checkEdit(outside, { role: "engineer", cwd: wt, worktree: wt, worktrees });
      expect(res).toEqual({ allow: false, reason: `${outside} is outside the worktree ${wt}` });
      expect(
        checkEdit(join(wt, "a.ts"), { role: "engineer", cwd: wt, worktree: wt, worktrees }),
      ).toEqual({
        allow: true,
      });
    }
  });

  test("with two roots an edit inside either is allowed and the second repo's main clone is not", () => {
    const root = tempDir();
    const one = join(root, "one", ".devd", "worktrees", "A-1");
    const two = join(root, "two", ".devd", "worktrees", "A-1");
    mkdirSync(one, { recursive: true });
    mkdirSync(join(two, "src"), { recursive: true });
    symlinkSync(join(root, "two"), join(two, "escape"));
    const worktrees = JSON.stringify([one, two]);
    const edit = (path: string) =>
      checkEdit(path, { role: "engineer", cwd: one, worktree: one, worktrees });
    expect(edit(join(one, "a.ts")).allow).toBe(true);
    expect(edit(join(two, "src", "a.ts")).allow).toBe(true);
    expect(edit(join(two, "new-dir", "b.ts")).allow).toBe(true);
    const main = join(root, "two", "src", "a.ts");
    expect(edit(main)).toEqual({
      allow: false,
      reason: `${main} is outside the worktrees ${one}, ${two}`,
    });
    expect(edit(join(two, "escape", "src", "a.ts")).allow).toBe(false);
    expect(edit(join(root, "new.ts")).allow).toBe(false);
    expect(edit("/etc/passwd").allow).toBe(false);
  });

  test("a list of roots that is not a JSON array of absolute paths denies every edit", () => {
    const root = tempDir();
    const wt = join(root, "A-1");
    mkdirSync(wt, { recursive: true });
    for (const worktrees of [
      "",
      "not json",
      "{}",
      "[]",
      '["relative/path"]',
      `["${wt}", 1]`,
      `"${wt}"`,
    ]) {
      const res = checkEdit(join(wt, "a.ts"), {
        role: "engineer",
        cwd: wt,
        worktree: wt,
        worktrees,
      });
      expect(res).toEqual({
        allow: false,
        reason: "DEVD_WORKTREES is not a JSON array of absolute paths, so no edit is allowed",
      });
    }
  });

  test("an Engineer without a known worktree may not edit; other roles are not bound", () => {
    expect(checkEdit("/x/a.ts", { role: "engineer", cwd: "/x", worktree: null }).allow).toBe(false);
    expect(checkEdit("/x/a.ts", { role: "tl", cwd: "/x", worktree: null }).allow).toBe(true);
    expect(checkEdit("/x/a.ts", { role: "em", cwd: "/x", worktree: null }).allow).toBe(true);
  });
});

describe("gcloud delete guard", () => {
  type Disk = { name: string; boot: boolean; autoDelete: boolean };
  const card = (...lines: string[]) =>
    `# Card\n\n## Delete targets\n\n${lines.map((l) => `- ${l}`).join("\n")}\n`;
  const VM1 = card("gce-instance vm1", "gce-disk vm1");
  const boot = (name: string): Disk => ({ name, boot: true, autoDelete: true });

  function setup(text: string | null = VM1, disks: Disk[] = [boot("vm1")]) {
    const describeCalls: { name: string; scope: unknown }[] = [];
    const calls = { card: 0, describe: describeCalls };
    const over: Partial<BashContext> = {
      readCardText: async () => {
        calls.card++;
        return text === null ? { ok: false, error: "no card" } : { ok: true, text };
      },
      describeInstance: async (name, scope) => {
        calls.describe.push({ name, scope });
        return { ok: true, disks };
      },
    };
    return { calls, over };
  }

  async function run(command: string, text: string | null = VM1, disks?: Disk[]) {
    const s = setup(text, disks);
    const d = await checkBash(command, ctx(s.over));
    return { d, calls: s.calls, reason: d.allow ? "" : d.reason };
  }

  const del = "gcloud compute instances delete";
  const withoutReader = (over: Partial<BashContext>): Partial<BashContext> =>
    over.describeInstance === undefined ? {} : { describeInstance: over.describeInstance };
  const withoutDescribe = (over: Partial<BashContext>): Partial<BashContext> =>
    over.readCardText === undefined ? {} : { readCardText: over.readCardText };

  test("instance delete needs the instance and its disks listed", async () => {
    const ok = await run(`${del} vm1 --zone z --quiet`);
    expect(ok.d.allow).toBe(true);
    expect(ok.calls.describe).toEqual([{ name: "vm1", scope: { zone: "z" } }]);
    expect((await run(`${del} vm2 --zone z`)).reason).toContain("gce-instance vm2");
    expect((await run(`${del} vm1 vm2`)).d.allow).toBe(false);
  });

  test("project flag and track are handled", async () => {
    const a = await run("gcloud --project=p compute instances delete vm1");
    expect(a.d.allow).toBe(true);
    expect(a.calls.describe[0]?.scope).toEqual({ project: "p" });
    expect((await run("gcloud beta compute instances delete vm1")).d.allow).toBe(true);
    expect((await run("gcloud beta compute instances delete vm2")).d.allow).toBe(false);
  });

  test("disk effects", async () => {
    const d1: Disk = { name: "d1", boot: false, autoDelete: true };
    const disks = [boot("vm1"), d1];
    expect((await run(`${del} vm1`, VM1, disks)).reason).toContain("gce-disk d1");
    const withD1 = card("gce-instance vm1", "gce-disk vm1", "gce-disk d1");
    expect((await run(`${del} vm1`, withD1, disks)).d.allow).toBe(true);
    expect((await run(`${del} vm1 --keep-disks=data`, VM1, disks)).d.allow).toBe(true);
    expect(
      (await run(`${del} vm1 --keep-disks=all`, card("gce-instance vm1"), disks)).d.allow,
    ).toBe(true);
    const d2: Disk = { name: "d2", boot: false, autoDelete: false };
    expect((await run(`${del} vm1 --delete-disks=all`, VM1, [boot("vm1"), d2])).reason).toContain(
      "d2",
    );
    const keepBoot = await run(
      `${del} vm1 --delete-disks=boot --keep-disks=boot`,
      card("gce-instance vm1"),
    );
    expect(keepBoot.d.allow).toBe(true);
    for (const [flag, value] of [
      ["--keep-disks=foo", "foo"],
      ["--delete-disks=foo", "foo"],
      ["--keep-disks", "true"],
      ["--delete-disks", "true"],
    ]) {
      const r = await run(`${del} vm1 ${flag}`);
      expect(r.reason).toBe(`unsupported disk option value: ${value}`);
      expect(r.calls.describe.length).toBe(1);
    }
  });

  test("disks, snapshots and images", async () => {
    const text = card("gce-disk d1", "gce-snapshot s1", "gce-image i1");
    for (const [kind, ok, other] of [
      ["disks", "d1", "s1"],
      ["snapshots", "s1", "i1"],
      ["images", "i1", "d1"],
    ]) {
      const base = `gcloud compute ${kind} delete`;
      const r = await run(`${base} ${ok}`, text);
      expect(r.d.allow).toBe(true);
      expect(r.calls.describe.length).toBe(0);
      expect((await run(`${base} nope`, text)).d.allow).toBe(false);
      expect((await run(`${base} ${other}`, text)).d.allow).toBe(false);
    }
  });

  test("variables and nested shells", async () => {
    expect((await run(`X=vm1; ${del} $X`)).d.allow).toBe(true);
    for (const c of [`${del} $UNSET`, `${del} $(printf vm1)`])
      expect((await run(c)).d.allow).toBe(false);
    for (const c of [`echo $(${del} vm2)`, `sh -c '${del} vm2'`, `eval "${del} vm2"`])
      expect((await run(c)).reason).toContain("gce-instance vm2");
    for (const c of [
      "gcloud compute $UNSET delete vm2",
      "gcloud $UNSET instances delete vm2",
      "gcloud compute instances $UNSET vm2",
    ]) {
      const r = await run(c);
      expect(r.reason).toContain("gcloud word cannot be determined:");
      expect(r.calls.card + r.calls.describe.length).toBe(0);
    }
    expect((await run("gcloud compute instances list --filter=$UNSET")).d.allow).toBe(true);
  });

  test("auto-delete, flags file, unsupported and other commands", async () => {
    const set = "gcloud compute instances set-disk-auto-delete vm1 --disk d1";
    expect((await run(`${set} --auto-delete`)).d.allow).toBe(false);
    const off = await run(`${set} --no-auto-delete`);
    expect(off.d.allow).toBe(true);
    expect(off.calls.card).toBe(0);
    expect((await run(`${del} vm1 --flags-file=f.yaml`)).d.allow).toBe(false);
    expect((await run("gcloud sql instances delete x")).reason).toBe(
      "cloud delete of sql instances delete is not supported by the delete-target guard",
    );
    for (const c of [
      "gcloud compute instances list",
      "gcloud compute instances stop vm1",
      "gcloud compute instances describe vm1",
    ]) {
      const r = await run(c);
      expect(r.d.allow).toBe(true);
      expect(r.calls.card).toBe(0);
    }
  });

  test("each failure denies with its own reason", async () => {
    const reasons = new Set<string>();
    const add = (r: { d: { allow: boolean }; reason: string }) => {
      expect(r.d.allow).toBe(false);
      reasons.add(r.reason);
    };
    add(await run(`${del} vm1`, null));
    add(await run(`${del} vm1`, "# Card\n"));
    const failing = ctx({
      readCardText: async () => ({ ok: true, text: VM1 }),
      describeInstance: async () => ({ ok: false, error: "boom" }),
    });
    const f = await checkBash(`${del} vm1`, failing);
    expect(f.allow).toBe(false);
    reasons.add(f.allow ? "" : f.reason);
    const noRead = await checkBash(`${del} vm1`, ctx(withoutReader(setup().over)));
    expect(noRead.allow).toBe(false);
    reasons.add(noRead.allow ? "" : noRead.reason);
    expect(noRead.allow ? "" : noRead.reason).toContain("not available");
    const noDescribe = await checkBash(`${del} vm1`, ctx(withoutDescribe(setup().over)));
    expect(noDescribe.allow).toBe(false);
    reasons.add(noDescribe.allow ? "" : noDescribe.reason);
    add(await run(`${del} '*'`));
    add(await run(`${del} projects/p/zones/z/instances/vm1`));
    expect(reasons.size).toBe(7);
    expect([...reasons].some((r) => r.includes("not a plain resource name"))).toBe(true);
    expect([...reasons].some((r) => r.includes("not available"))).toBe(true);
  });
});
