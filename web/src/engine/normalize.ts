const EDITION_NOISE_RE =
  /\s*[\(\[][^\)\]]*\b(?:deluxe|expanded|remaster(?:ed)?|anniversary|special|bonus|explicit|live|edition|version|mono|stereo)\b[^\)\]]*[\)\]]\s*/gi;

export function stripTitleNoise(title: string): string {
  const withoutNoise = title.replace(EDITION_NOISE_RE, ' ');
  return withoutNoise
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function normalizeText(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function normalizeKey(artist: string, title: string): string {
  return `${normalizeText(artist)}::${stripTitleNoise(title)}`;
}
