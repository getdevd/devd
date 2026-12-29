---
description: Set up devd on this machine and bind this repo to a tracker project
---

Set up devd for the repo in the current folder. Run each step in order. Stop and
tell the user when a step fails.

1. Fetch `install.sh` from the newest stable release of getdevd/devd and run it:

   ```sh
   curl -fsSL "https://raw.githubusercontent.com/getdevd/devd/main/scripts/install.sh" -o install.sh
   bash install.sh
   ```

2. Run `devd doctor`. Fix what it reports.
3. Run `devd init` in the repo folder. Fix what it reports and run it again.
   When it prints `run this in your own terminal: devd init`, tell the user to run
   `devd init` in their own terminal, then wait until the user says it is done.
   Never ask the user to paste the Linear key into this chat.
4. Find the default branch and the project that `devd init` made, then run:

   ```sh
   git symbolic-ref refs/remotes/origin/HEAD
   devd repo add <path> --default-branch <branch> --project <project>
   ```

   `<branch>` is the name after `refs/remotes/origin/`. `<project>` is the project
   that `devd init` printed. `<path>` is the repo folder.
5. Read `tick.auto_spawn` from `~/.devd/config.json`:

   ```sh
   bun -e 'console.log(JSON.parse(require("fs").readFileSync(process.env.HOME + "/.devd/config.json", "utf8")).tick?.auto_spawn)'
   ```

   When it is not `true`, stop and tell the user that devd will not start Engineers
   by itself.
6. Show the user the name of the chief of staff session that `devd init` asked
   for (empty answer: `Dave`). Show the two commands that make a first card and
   move it to ready, from the section "Your first task" of the README:

   ```sh
   devd card create "<title>" --project <project> --type feature --priority medium --body-file card.md
   devd card move <card-id> ready --project <project>
   ```

   Make no card without the user's word.

Consent: `devd init` asks the user if devd may run Claude in bypass permissions
mode. Never answer that question for the user. Never set `claude_bypass_accepted`
or `skipDangerousModePermissionPrompt` yourself.
