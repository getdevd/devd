/**
 * The config with each project `repo` that holds a placeholder path (`/r/...`) set to `dir`: a
 * project's repo is always a checkout path, so a test that ships or verifies in a real clone
 * names that clone.
 */
export function inClone<T extends { projects?: Record<string, { repo: string }> | undefined }>(
  config: T,
  dir: string,
): T {
  if (config.projects === undefined) return config;
  const projects = Object.fromEntries(
    Object.entries(config.projects).map(([name, p]) => [
      name,
      p.repo.startsWith("/r/") ? { ...p, repo: dir } : p,
    ]),
  );
  return { ...config, projects };
}
