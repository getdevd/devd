/**
 * The docker step prunes every local builder and removes old per-card images; a stopped Docker
 * does not stop the other steps; old devd versions go only under the install lock.
 */
import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { git, makeRig, NOW, type Rig } from "../../helpers/cleanup-rig.ts";

const stamp = (secondsAgo: number) =>
  `${new Date((NOW - secondsAgo) * 1000).toISOString().replace("T", " ").slice(0, 19)} +0000 UTC`;

/** A docker that records its calls and lists two builders and four unused images. */
function fakeDocker(r: Rig): string {
  const calls = join(r.state, "docker.calls");
  const builder = (name: string) =>
    JSON.stringify({
      Name: name,
      Driver: "docker",
      Nodes: [{ Name: name, Endpoint: "default", Status: "running" }],
    });
  writeFileSync(
    join(r.bin, "docker"),
    `#!/bin/sh
echo "$*" >>"${calls}"
case "$1 $2" in
  "buildx ls") printf '%s\\n%s\\n' '${builder("default")}' '${builder("b-1")}' ;;
  "image ls")
    printf 'r:ci-1|${stamp(3 * 3600)}\\nr:ci-x|${stamp(3600)}\\nr:ci-2|${stamp(1800)}\\ns:1|${stamp(3 * 3600)}\\n' ;;
  "system df") ;;
  "volume ls") ;;
  "ps -q") ;;
  "ps -a") ;;
  "buildx du") exit 1 ;;
  *) echo "Total reclaimed space: 0B" ;;
esac
exit 0
`,
    { mode: 0o755 },
  );
  return calls;
}
const calls = (file: string) =>
  existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : [];

describe("scripts/disk-cleanup.sh docker", () => {
  test("every builder is pruned and only old non-newest images of a repository go", async () => {
    const r = await makeRig();
    const file = fakeDocker(r);
    await r.run();
    const got = calls(file);
    expect(got).toContain("buildx prune --builder default -af --keep-storage 5GB");
    expect(got).toContain("buildx prune --builder b-1 -af --keep-storage 5GB");
    expect(got.filter((c) => c.startsWith("image rm"))).toEqual(["image rm r:ci-1"]);
    expect(r.log()).toContain("category=build-cache freed_bytes=0 builder=b-1");
  });

  test("a build in progress stops the prunes and the image removals but not the rest", async () => {
    const r = await makeRig();
    const file = fakeDocker(r);
    r.fakeProc(72, { cmdline: "docker\0build\0.\0" });
    await r.run();
    const got = calls(file);
    expect(got.filter((c) => c.startsWith("buildx prune") || c.startsWith("image rm"))).toEqual([]);
    expect(got).toContain("container prune -f");
    expect(got).toContain("image prune -f");
    expect(got.some((c) => c.startsWith("volume ls"))).toBe(true);
  });

  test("a stopped Docker does not stop the worktree step; another failure does", async () => {
    const run = async (message: string) => {
      const r = await makeRig();
      writeFileSync(join(r.bin, "docker"), `#!/bin/sh\necho "${message}" >&2\nexit 1\n`, {
        mode: 0o755,
      });
      const path = join(r.repo, ".devd/worktrees/MOX-5");
      // Unmarked, closed card, head on the upstream: the rule of today removes it.
      await git(r.repo, ["worktree", "add", "-q", "-b", "devd/MOX-5", path, "main"]);
      await r.run();
      return { r, path };
    };
    const stopped = await run(
      "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?",
    );
    expect(existsSync(stopped.path)).toBe(false);
    expect(stopped.r.log()).not.toContain("container-mounts-unavailable");
    const denied = await run(
      "permission denied while trying to connect to the Docker daemon socket",
    );
    expect(existsSync(denied.path)).toBe(true);
    expect(denied.r.log()).toContain("skipped=container-mounts-unavailable");
  });
});

describe("scripts/disk-cleanup.sh devd versions", () => {
  async function bins() {
    const r = await makeRig();
    const bin = join(r.home, ".devd/bin");
    for (const v of ["0.0.1", "0.0.2", "0.0.3", "0.0.4", "0.0.5"]) {
      mkdirSync(join(bin, v), { recursive: true });
      writeFileSync(join(bin, v, "devd"), "x");
      const at = v === "0.0.5" ? NOW - 3600 : NOW - 2 * 86_400;
      utimesSync(join(bin, v), at, at);
    }
    writeFileSync(join(bin, "disk-cleanup.sh"), "#!/bin/sh\n");
    mkdirSync(join(r.home, ".local/bin"), { recursive: true });
    const link = join(r.home, ".local/bin/devd");
    symlinkSync(join(bin, "0.0.4/devd"), link);
    r.fakeProc(73, { exe: join(bin, "0.0.1/devd") });
    const left = () =>
      ["0.0.1", "0.0.2", "0.0.3", "0.0.4", "0.0.5"].filter((v) => existsSync(join(bin, v)));
    return { r, bin, link, left };
  }

  test("installed, running and recent versions stay; the others go", async () => {
    const b = await bins();
    await b.r.run();
    expect(b.left()).toEqual(["0.0.1", "0.0.4", "0.0.5"]);
    expect(existsSync(join(b.bin, "disk-cleanup.sh"))).toBe(true);
    expect(b.r.log()).toContain("category=bins");
  });

  test("nothing goes while another process holds the install lock", async () => {
    const b = await bins();
    // A flock that fails at once is a lock that another process holds.
    writeFileSync(join(b.r.bin, "flock"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    await b.r.run();
    expect(b.left()).toHaveLength(5);
    expect(b.r.log()).toContain("skipped=install-lock");
  });

  test("with no link into the bin folder nothing goes", async () => {
    const b = await bins();
    unlinkSync(b.link);
    await b.r.run();
    expect(b.left()).toHaveLength(5);
  });
});
