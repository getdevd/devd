import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { startDeadline } from "../../../src/core/deadline.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { gitRunner, ShipGit } from "../../../src/vcs/git.ts";
import { ShipRepo } from "../../helpers/ship-repo.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";

async function open(repo: ShipRepo): Promise<ShipGit> {
  const clock = new SupervisedClock(0);
  const runner = gitRunner({
    clock,
    logger: new MemoryLogger(clock),
    env: repo.env(),
  });
  const git = await ShipGit.open(repo.dir, runner, startDeadline(8_000));
  if (!git.ok) throw new Error(git.error.detail);
  return git.value;
}

// Setup runs a few real git commands; the git deadline below is 8 s.
setDefaultTimeout(20_000);

const FILE = "line1\nline2\nline3\nline4\nline5\nline6\nline7\n";

describe("ShipGit.patchId", () => {
  test("equal for the same change on two bases, different for another change or a space in a string", async () => {
    const repo = await ShipRepo.create();
    await repo.commit({ "f.txt": FILE, "s.ts": "const s = 'a b';\n" }, "Add files");
    const base1 = await repo.gitIn(repo.dir, ["rev-parse", "HEAD"]);
    await repo.commit({ "f.txt": FILE.replace("line4", "LINE4") }, "Card edit");
    const head1 = await repo.gitIn(repo.dir, ["rev-parse", "HEAD"]);
    // Main changes the line right next to the edit.
    await repo.gitIn(repo.dir, ["checkout", "-q", "-b", "alt", base1]);
    await repo.commit({ "f.txt": FILE.replace("line3", "main3") }, "Main change");
    const base2 = await repo.gitIn(repo.dir, ["rev-parse", "HEAD"]);
    await repo.commit(
      { "f.txt": FILE.replace("line3", "main3").replace("line4", "LINE4") },
      "Card edit again",
    );
    const head2 = await repo.gitIn(repo.dir, ["rev-parse", "HEAD"]);
    await repo.commit(
      { "f.txt": FILE.replace("line3", "main3").replace("line4", "LINE4X") },
      "Other",
    );
    const head3 = await repo.gitIn(repo.dir, ["rev-parse", "HEAD"]);
    await repo.gitIn(repo.dir, ["checkout", "-q", "-b", "sp", base1]);
    await repo.commit({ "s.ts": "const s = 'a  b';\n" }, "Space");
    const head4 = await repo.gitIn(repo.dir, ["rev-parse", "HEAD"]);
    await repo.gitIn(repo.dir, ["checkout", "-q", "-b", "sp2", base1]);
    await repo.commit({ "s.ts": "const s = 'a b ';\n" }, "Other space");
    const head5 = await repo.gitIn(repo.dir, ["rev-parse", "HEAD"]);

    const git = await open(repo);
    const id = async (b: string, h: string) => {
      const r = await git.patchId(b, h);
      if (!r.ok) throw new Error(r.error.detail);
      return r.value;
    };
    const a = await id(base1, head1);
    expect(a).not.toBeNull();
    expect(await id(base2, head2)).toBe(a);
    expect(await id(base2, head3)).not.toBe(a);
    expect(await id(base1, head4)).not.toBe(await id(base1, head5));
    expect(await id(base1, base1)).toBeNull();
  });
});
