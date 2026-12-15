export const MUSIC_SPECTRUM_BANDS = 40;

/** One meter output line: a JSON array of band levels from 0 to 1, or null if it is malformed. */
export function parseMeterReading(line: string): ReadonlyArray<number> | null {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  return Array.isArray(value) &&
    value.length === MUSIC_SPECTRUM_BANDS &&
    value.every((band) => typeof band === "number" && band >= 0 && band <= 1)
    ? value
    : null;
}
