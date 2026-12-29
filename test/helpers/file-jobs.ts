/**
 * The file limit a gate case needs. One shared fake clock cannot time files that run at
 * once: one file moves it under the other. Kept free of imports so a unit test can load it.
 */
export function fileJobsFor(
  env: Readonly<Record<string, string>> | undefined,
): Record<string, string> {
  return env?.DEVD_TEST_RUN_CLOCK === undefined ? {} : { DEVD_TEST_RUN_FILE_JOBS: "1" };
}
