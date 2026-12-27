const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: string): boolean {
  return UUID_RE.test((value || '').trim());
}

function slugSegment(input: string | null | undefined, uppercase = false): string {
  const cleaned = (input || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/['’`]/g, '')
    .replace(/[^a-zA-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .replace(/_+/g, '_');
  return uppercase ? cleaned.toUpperCase() : cleaned;
}

/**
 * Generates a readable slug like:
 *   DUHAGURUKE_DUSHIMIRE_IMANA_Chorale_Le_Bon_Berger
 */
export function buildSongSlug(
  name: string,
  artist?: string | null,
): string {
  const titlePart = slugSegment(name, true);
  const artistRaw = (artist || '').trim();
  const ignoreArtist =
    !artistRaw || /^(unknown|unknown artist|unknown composer|n\/a)$/i.test(artistRaw);
  const artistPart = ignoreArtist ? '' : slugSegment(artistRaw, false);

  const combined = [titlePart, artistPart].filter(Boolean).join('_');
  const trimmed = combined.slice(0, 120).replace(/_+$/g, '');
  return trimmed || 'SONG';
}
