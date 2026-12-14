/** The most photos one mosaic holds. */
export const PHOTO_MOSAIC_MAX = 5;

/** Photo mosaic grid: up to five photos, the first one large. */
export const photoMosaicGrid = "grid h-64 grid-cols-4 grid-rows-2 gap-2";

/** A photo's cell in a mosaic of two to five. */
export function photoMosaicCell(count: number, index: number): string {
  if (index === 0 || count === 2) return "col-span-2 row-span-2";
  if (count === 3) return "col-span-2";
  if (count === 4 && index === 1) return "col-span-2";
  return "";
}

/** Photos in groups of up to five, keyed by each group's first photo. */
export function photoMosaicGroups<T>(photos: readonly T[]): Map<T, T[]> {
  const groups = new Map<T, T[]>();
  for (let start = 0; start < photos.length; start += PHOTO_MOSAIC_MAX) groups.set(photos[start]!, photos.slice(start, start + PHOTO_MOSAIC_MAX));
  return groups;
}
