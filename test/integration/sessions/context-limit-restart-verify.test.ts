import { expect, setDefaultTimeout, test } from "bun:test";
import { budget } from "../../helpers/budget.ts";
import { rig } from "../../helpers/context-restart-rig.ts";
import { GitRepo } from "../../helpers/git-repo.ts";
import { storeVerify } from "../../helpers/ship-repo.ts";

// One repo of about 6 git commands, and the key read of the resume brief.
setDefaultTimeout(budget({ git: 15 }));

test("the new conversation after a context-limit stop carries the card's last verify result", async () => {
  const repo = await GitRepo.create({ "seed.txt": "seed\n" });
  await repo.git(["checkout", "-q", "-b", "work"]);
  repo.write("work.txt", "work\n");
  await repo.commitAll("work");
  const key = {
    base: await repo.git(["merge-base", "main", "HEAD"]),
    tree: await repo.git(["rev-parse", "HEAD^{tree}"]),
  };
  const r = rig({
    reason: "context limit",
    cwd: repo.dir,
    seed: (store) => storeVerify(store, "C-1", key, false, ["static"]),
  });
  expect((await r.resume()).ok).toBe(true);
  const { args, message } = r.launched();
  expect(args[0]).toBe("--session-id");
  expect(message).toContain("Verification: unmet; run devd verify --card C-1");
});
