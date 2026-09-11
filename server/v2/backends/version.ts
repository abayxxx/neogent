export interface SemVer {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
}

export interface PinnedRange {
  readonly min: string;
  readonly max: string;
}

export function parseSemVer(versionString: string): SemVer | null {
  const match = /(?:^|\s|v)(\d+)\.(\d+)\.(\d+)(?:[-+.\w]*)?(?:\s|$)/u.exec(versionString);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (
    !Number.isSafeInteger(major) ||
    !Number.isSafeInteger(minor) ||
    !Number.isSafeInteger(patch)
  ) {
    return null;
  }
  return { major, minor, patch };
}

function compareSemVer(a: SemVer, b: SemVer): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  return a.patch - b.patch;
}

export function isVersionInRange(versionString: string, range: PinnedRange): boolean {
  const parsed = parseSemVer(versionString);
  const minParsed = parseSemVer(range.min);
  const maxParsed = parseSemVer(range.max);
  if (!parsed || !minParsed || !maxParsed) return false;

  const afterMin = compareSemVer(parsed, minParsed) >= 0;
  const beforeMax = compareSemVer(parsed, maxParsed) <= 0;
  return afterMin && beforeMax;
}
