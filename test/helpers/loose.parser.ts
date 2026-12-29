/** Gives a test fixture the type a seam expects, where the fixture holds only the used fields. */
export const loose = <T>(value: unknown): T => value as T;
