import { DailyRecommendation } from '../types';
import { getCoverProxyUrl } from './apiClient';
import { getLocalDateIso } from './storage';
import { getStoredSpotifyDisplayName } from './spotifyOAuth';

export const STORY_WIDTH = 1080;
export const STORY_HEIGHT = 1920;
export const STORY_SITE_URL = 'https://nkzr4.github.io/aotd/';

const TOPO_PATH_D =
  'M734.567 34.372c-28.692 61.724-23.266 100.422 16.275 116.094 ' +
  '59.313 23.508 200.347 32.911 259.299 83.906 58.95 50.994 238.697 ' +
  '11.572 269.438-75.95C1310.32 70.9 1365.669-64 1073.808-64c-194.576 ' +
  '0-307.654 32.79-339.24 98.372h-.001z';

const TOPO_LAYERS: Array<[string, number, number, number, number]> = [
  ['rgb(105, 16, 87)', -1800, 60, 2.8, 30.0],
  ['rgb(101, 32, 96)', -1650, 55, 2.65, 27.5],
  ['rgb(96, 47, 106)', -1500, 50, 2.5, 25.0],
  ['rgb(92, 63, 115)', -1350, 45, 2.35, 22.5],
  ['rgb(87, 79, 124)', -1200, 40, 2.2, 20.0],
  ['rgb(83, 94, 133)', -1050, 35, 2.05, 17.5],
  ['rgb(79, 110, 143)', -900, 30, 1.9, 15.0],
  ['rgb(74, 126, 152)', -750, 25, 1.75, 12.5],
  ['rgb(70, 141, 161)', -600, 20, 1.6, 10.0],
  ['rgb(65, 157, 170)', -450, 15, 1.45, 7.5],
  ['rgb(61, 173, 180)', -300, 10, 1.3, 5.0],
  ['rgb(56, 188, 189)', -150, 5, 1.15, 2.5],
];

export interface StoryRenderResult {
  blob: Blob;
  dataUrl: string;
  fileName: string;
}

export interface StoryShowcaseAlbum {
  albumId: string;
  title: string;
  artists: string[];
  genres: string[];
  releaseYear: number | null;
  coverUrl: string;
  fallbackCoverUrl?: string;
  isOriginalMain: boolean;
}

export function resolveStoryAlbums(
  rec: DailyRecommendation,
  featuredIndex = 0
): { featured: StoryShowcaseAlbum; secondary: StoryShowcaseAlbum[] } {
  const all: StoryShowcaseAlbum[] = [
    {
      albumId: rec.mainAlbum.albumId,
      title: rec.mainAlbum.title,
      artists: rec.mainAlbum.artists,
      genres: rec.mainAlbum.genres,
      releaseYear: rec.mainAlbum.releaseYear,
      coverUrl: rec.mainAlbum.coverUrl,
      fallbackCoverUrl: rec.mainAlbum.fallbackCoverUrl,
      isOriginalMain: true,
    },
    ...rec.alternatives.slice(0, 2).map((alt) => ({
      albumId: alt.albumId,
      title: alt.title,
      artists: alt.artists,
      genres: alt.genres,
      releaseYear: alt.releaseYear,
      coverUrl: alt.coverUrl,
      fallbackCoverUrl: alt.fallbackCoverUrl,
      isOriginalMain: false,
    })),
  ];

  const safeIdx =
    Number.isInteger(featuredIndex) && featuredIndex >= 0 && featuredIndex < all.length
      ? featuredIndex
      : 0;

  return {
    featured: all[safeIdx],
    secondary: all.filter((_, idx) => idx !== safeIdx),
  };
}

export function buildStoryFileName(date: string): string {
  const safeDate = (date || getLocalDateIso()).replace(/[^0-9-]/g, '');
  return `album-do-dia-${safeDate || 'story'}.jpg`;
}

export function extractSpotifyDisplayName(
  profileLabel?: string,
  fallbackName?: string | null
): string | null {
  const cleanLabel = (profileLabel ?? '').trim();
  const wrapped = /^spotify\s*\(([^)]+)\)$/i.exec(cleanLabel);
  const candidate = (wrapped ? wrapped[1] : cleanLabel).trim();

  if (candidate && !/^(conta\s+spotify|spotify|spotify\s+oauth)$/i.test(candidate)) {
    return candidate;
  }

  const fb = (fallbackName ?? '').trim();
  if (fb && !/^(conta\s+spotify|spotify|spotify\s+oauth)$/i.test(fb)) {
    return fb;
  }

  return null;
}

export function buildStoryHeaderTitle(
  profileLabel?: string,
  fallbackName?: string | null
): string {
  const name = extractSpotifyDisplayName(profileLabel, fallbackName);
  if (name) {
    return `ÁLBUM DO DIA DE ${name.toUpperCase()}`;
  }
  return 'ÁLBUM DO DIA';
}

export function isMobileDevice(
  ua = typeof navigator !== 'undefined' ? navigator.userAgent : '',
  maxTouchPoints = typeof navigator !== 'undefined' ? navigator.maxTouchPoints ?? 0 : 0
): boolean {
  if (/Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(ua)) {
    return true;
  }
  return /Macintosh/i.test(ua) && maxTouchPoints > 1;
}

export function wrapTextLines(
  text: string,
  maxWidth: number,
  measureWidth: (candidate: string) => number,
  maxLines = 2
): string[] {
  const clean = text.trim().replace(/\s+/g, ' ');
  if (!clean) return [];

  const words = clean.split(' ');
  const lines: string[] = [];
  let current = '';

  const fitEllipsis = (val: string): string => {
    let trimmed = val.trim();
    while (trimmed.length > 1 && measureWidth(`${trimmed}…`) > maxWidth) {
      trimmed = trimmed.slice(0, -1).trimEnd();
    }
    return `${trimmed}…`;
  };

  for (let i = 0; i < words.length; i += 1) {
    const word = words[i];
    const next = current ? `${current} ${word}` : word;
    if (measureWidth(next) <= maxWidth) {
      current = next;
      continue;
    }

    if (!current) {
      if (lines.length + 1 >= maxLines) {
        lines.push(fitEllipsis(word));
        return lines;
      }
      lines.push(fitEllipsis(word));
      current = '';
      continue;
    }

    if (lines.length + 1 >= maxLines) {
      lines.push(fitEllipsis(current));
      return lines;
    }

    lines.push(current);
    current = word;
  }

  if (current) {
    lines.push(measureWidth(current) > maxWidth ? fitEllipsis(current) : current);
  }

  return lines.slice(0, maxLines);
}

function traceRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
): void {
  const radius = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
  ctx.lineTo(x + radius, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.closePath();
}

function loadImageFromBlob(blob: Blob): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const objectUrl = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(objectUrl);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      reject(new Error('Falha ao decodificar imagem da capa.'));
    };
    img.src = objectUrl;
  });
}

async function fetchCoverAsImage(url: string): Promise<HTMLImageElement | null> {
  if (!url) return null;

  const candidates = [url];
  const proxied = getCoverProxyUrl(url);
  if (proxied) {
    candidates.push(proxied);
  }

  for (let i = 0; i < candidates.length; i += 1) {
    try {
      const res = await fetch(candidates[i], {
        mode: 'cors',
        cache: i === 0 ? 'reload' : 'default',
      });
      if (!res.ok) continue;
      const blob = await res.blob();
      if (!blob || blob.size === 0) continue;
      return await loadImageFromBlob(blob);
    } catch {
      // fallback to Worker proxy or secondary cover URL
    }
  }
  return null;
}

async function loadBestCoverImage(
  primaryUrl: string,
  fallbackUrl?: string
): Promise<HTMLImageElement | null> {
  const first = await fetchCoverAsImage(primaryUrl);
  if (first) return first;
  if (fallbackUrl && fallbackUrl !== primaryUrl) {
    return fetchCoverAsImage(fallbackUrl);
  }
  return null;
}

function buildTopographySvgDataUrl(): string {
  const layersMarkup = TOPO_LAYERS.map(
    ([color, tx, ty, scale, skew]) =>
      `<path d="${TOPO_PATH_D}" fill="${color}" fill-rule="nonzero" transform="translate(${tx}, ${ty}) scale(${scale}, ${scale}) skewX(${skew})" />`
  ).join('');

  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${STORY_WIDTH}" height="${STORY_HEIGHT}" viewBox="0 0 1920 1080" preserveAspectRatio="xMidYMid slice">` +
    `<rect width="1920" height="1080" fill="#120916" />` +
    `<path d="${TOPO_PATH_D}" fill="#FFFA72" fill-rule="nonzero" />` +
    layersMarkup +
    `</svg>`;

  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

function loadSvgImage(dataUrl: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Falha ao carregar fundo topográfico.'));
    img.src = dataUrl;
  });
}

function drawRoundedCover(
  ctx: CanvasRenderingContext2D,
  img: HTMLImageElement | null,
  x: number,
  y: number,
  size: number,
  radius: number,
  withHalo = false
): void {
  if (withHalo) {
    ctx.save();
    traceRoundedRect(ctx, x - 4, y - 4, size + 8, size + 8, radius + 3);
    const haloGrad = ctx.createLinearGradient(x, y + size, x + size, y);
    haloGrad.addColorStop(0, 'rgba(105, 16, 87, 0.72)');
    haloGrad.addColorStop(0.62, 'rgba(56, 188, 189, 0.58)');
    haloGrad.addColorStop(1, 'rgba(255, 250, 114, 0.62)');
    ctx.shadowColor = 'rgba(56, 188, 189, 0.28)';
    ctx.shadowBlur = 40;
    ctx.fillStyle = haloGrad;
    ctx.fill();
    ctx.restore();
  }

  ctx.save();
  ctx.shadowColor = 'rgba(0, 0, 0, 0.45)';
  ctx.shadowBlur = 34;
  ctx.shadowOffsetY = 14;
  traceRoundedRect(ctx, x, y, size, size, radius);
  ctx.fillStyle = '#1f1426';
  ctx.fill();
  ctx.restore();

  ctx.save();
  traceRoundedRect(ctx, x, y, size, size, radius);
  ctx.clip();
  if (img) {
    ctx.drawImage(img, x, y, size, size);
  } else {
    const grad = ctx.createLinearGradient(x, y + size, x + size, y);
    grad.addColorStop(0, '#691057');
    grad.addColorStop(0.6, '#38bcbd');
    grad.addColorStop(1, '#FFFA72');
    ctx.fillStyle = grad;
    ctx.fillRect(x, y, size, size);
  }
  ctx.restore();
}

function drawGlassCard(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  ambientImg: HTMLImageElement | null = null
): void {
  ctx.save();
  ctx.shadowColor = 'rgba(0, 0, 0, 0.56)';
  ctx.shadowBlur = 52;
  ctx.shadowOffsetY = 22;
  ctx.fillStyle = 'rgba(18, 9, 24, 0.64)';
  ctx.fillRect(x, y, w, h);
  ctx.restore();

  ctx.save();
  ctx.beginPath();
  ctx.rect(x, y, w, h);
  ctx.clip();

  if (ambientImg) {
    ctx.save();
    ctx.globalAlpha = 0.14;
    if ('filter' in ctx) {
      ctx.filter = 'blur(52px) saturate(1.15)';
    }
    ctx.drawImage(ambientImg, x - 60, y - 60, w + 120, h + 120);
    ctx.restore();
  }

  const overlayGrad = ctx.createLinearGradient(x, y, x, y + h);
  overlayGrad.addColorStop(0, 'rgba(255, 255, 255, 0.03)');
  overlayGrad.addColorStop(1, 'rgba(18, 9, 24, 0.14)');
  ctx.fillStyle = overlayGrad;
  ctx.fillRect(x, y, w, h);
  ctx.restore();
}

export async function renderStoryCardJpeg(
  rec: DailyRecommendation,
  featuredIndex = 0
): Promise<StoryRenderResult> {
  if (typeof document !== 'undefined' && document.fonts?.ready) {
    await document.fonts.ready.catch(() => undefined);
  }

  const canvas = document.createElement('canvas');
  canvas.width = STORY_WIDTH;
  canvas.height = STORY_HEIGHT;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Contexto de imagem 2D indisponível neste navegador.');
  }

  const { featured: mainAlbum, secondary: alternatives } = resolveStoryAlbums(rec, featuredIndex);
  const [topoImg, mainCover, ...altCovers] = await Promise.all([
    loadSvgImage(buildTopographySvgDataUrl()).catch(() => null),
    loadBestCoverImage(mainAlbum.coverUrl, mainAlbum.fallbackCoverUrl),
    ...alternatives
      .slice(0, 2)
      .map((alt) => loadBestCoverImage(alt.coverUrl, alt.fallbackCoverUrl)),
  ]);

  // 1. Background & Scrim
  ctx.fillStyle = '#120916';
  ctx.fillRect(0, 0, STORY_WIDTH, STORY_HEIGHT);
  if (topoImg) {
    ctx.drawImage(topoImg, 0, 0, STORY_WIDTH, STORY_HEIGHT);
  }
  ctx.fillStyle = 'rgba(14, 7, 18, 0.34)';
  ctx.fillRect(0, 0, STORY_WIDTH, STORY_HEIGHT);

  const fontSans = "'Outfit', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";

  // 2. Masthead (left: ÁLBUM DO DIA DE <USER>, right: YYYY-MM-DD)
  const headerTitle = buildStoryHeaderTitle(rec.profileLabel, getStoredSpotifyDisplayName());
  ctx.save();
  ctx.font = `500 22px ${fontSans}`;
  const dateWidth = ctx.measureText(rec.date).width;
  const maxTitleWidth = STORY_WIDTH - 128 - dateWidth - 28;

  ctx.font = `700 22px ${fontSans}`;
  const headerLines = wrapTextLines(
    headerTitle,
    maxTitleWidth,
    (candidate) => ctx.measureText(candidate).width,
    1
  );

  ctx.fillStyle = '#38bcbd';
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  ctx.fillText(headerLines[0] ?? 'ÁLBUM DO DIA', 64, 106);

  ctx.font = `500 22px ${fontSans}`;
  ctx.fillStyle = '#d7c7de';
  ctx.textAlign = 'right';
  ctx.fillText(rec.date, STORY_WIDTH - 64, 106);

  ctx.strokeStyle = 'rgba(56, 188, 189, 0.22)';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(64, 142);
  ctx.lineTo(STORY_WIDTH - 64, 142);
  ctx.stroke();
  ctx.restore();

  // 3. Pre-measure compact card dimensions (eliminating empty voids)
  const mainCardX = 64;
  const mainCardW = STORY_WIDTH - 128; // 952
  const mainCoverSize = 532;
  const kickerH = 34;

  ctx.font = `600 44px ${fontSans}`;
  const mainTitleLines = wrapTextLines(
    mainAlbum.title,
    mainCardW - 96,
    (candidate) => ctx.measureText(candidate).width,
    2
  );

  ctx.font = `500 27px ${fontSans}`;
  const mainSubText = `${mainAlbum.artists.join(', ')}${mainAlbum.releaseYear ? ` · ${mainAlbum.releaseYear}` : ''}`;
  const mainSubLines = wrapTextLines(
    mainSubText,
    mainCardW - 96,
    (candidate) => ctx.measureText(candidate).width,
    1
  );

  const genres = mainAlbum.genres.slice(0, 4);
  const chipPadX = 22;
  const chipH = 38;
  const chipGap = 12;
  const maxRowW = mainCardW - 88;
  const genreRows: Array<Array<{ label: string; w: number }>> = [];

  if (genres.length > 0) {
    ctx.font = `600 20px ${fontSans}`;
    const measured = genres.map((label) => ({
      label,
      w: Math.min(maxRowW, ctx.measureText(label).width + chipPadX * 2),
    }));

    let currentRow: typeof measured = [];
    let currentRowW = 0;
    for (const chip of measured) {
      const nextW = currentRow.length === 0 ? chip.w : currentRowW + chipGap + chip.w;
      if (nextW <= maxRowW || currentRow.length === 0) {
        currentRow.push(chip);
        currentRowW = nextW;
      } else {
        genreRows.push(currentRow);
        currentRow = [chip];
        currentRowW = chip.w;
      }
    }
    if (currentRow.length > 0) genreRows.push(currentRow);
  }
  const visibleGenreRows = genreRows.slice(0, 2);

  const mainTitleLineH = 52;
  const mainMetaBlockH =
    kickerH +
    24 +
    mainTitleLines.length * mainTitleLineH +
    10 +
    32 +
    (visibleGenreRows.length > 0
      ? 24 + visibleGenreRows.length * chipH + (visibleGenreRows.length - 1) * chipGap
      : 0);

  const mainPadY = 44;
  const mainCardH = mainPadY + mainCoverSize + 34 + mainMetaBlockH + mainPadY;

  // Measure Alternatives tightly
  const altList = alternatives.slice(0, 2);
  const gap = 28;
  const altCardW = (mainCardW - gap) / 2; // 462
  const altCoverSize = 296;
  const altPadY = 30;
  const altTitleLineH = 32;

  ctx.font = `600 26px ${fontSans}`;
  const altLayouts = altList.map((alt) => {
    const titleLines = wrapTextLines(
      alt.title,
      altCardW - 44,
      (candidate) => ctx.measureText(candidate).width,
      2
    );
    ctx.font = `500 21px ${fontSans}`;
    const artistLines = wrapTextLines(
      alt.artists.join(', '),
      altCardW - 44,
      (candidate) => ctx.measureText(candidate).width,
      1
    );
    ctx.font = `600 26px ${fontSans}`;
    const yearText = alt.releaseYear ? String(alt.releaseYear) : '';
    const textH = titleLines.length * altTitleLineH + 6 + 26 + (yearText ? 26 : 0);
    return { alt, titleLines, artistLines, yearText, textH };
  });

  const maxAltTextH = altLayouts.reduce((m, l) => Math.max(m, l.textH), 0);
  const altCardH =
    altLayouts.length > 0 ? altPadY + altCoverSize + 26 + maxAltTextH + altPadY : 0;

  // Center entire showcase vertically between masthead line (y=142) and footer (y=1834)
  const sectionGap = 52;
  const altLabelSpace = altLayouts.length > 0 ? 48 : 0;
  const totalBlockH =
    mainCardH + (altLayouts.length > 0 ? sectionGap + altLabelSpace + altCardH : 0);
  const safeTop = 166;
  const safeBottom = 1834;
  const mainCardY = Math.max(
    safeTop,
    Math.round(safeTop + (safeBottom - safeTop - totalBlockH) / 2)
  );

  // 4. Draw Main Album Card (tightly fitted, centered stack)
  drawGlassCard(ctx, mainCardX, mainCardY, mainCardW, mainCardH, mainCover);

  const mainCoverX = Math.round((STORY_WIDTH - mainCoverSize) / 2);
  const mainCoverY = mainCardY + mainPadY;
  drawRoundedCover(ctx, mainCover, mainCoverX, mainCoverY, mainCoverSize, 22, true);

  let cursorY = mainCoverY + mainCoverSize + 34;

  // Kicker pill
  ctx.save();
  ctx.font = `700 17px ${fontSans}`;
  const kickerText = 'DESTAQUE DE HOJE';
  const kickerW = ctx.measureText(kickerText).width + 36;
  traceRoundedRect(ctx, STORY_WIDTH / 2 - kickerW / 2, cursorY, kickerW, kickerH, 999);
  ctx.fillStyle = 'rgba(30, 14, 40, 0.65)';
  ctx.fill();
  ctx.strokeStyle = 'rgba(56, 188, 189, 0.28)';
  ctx.lineWidth = 1.5;
  ctx.stroke();

  ctx.fillStyle = '#38bcbd';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(kickerText, STORY_WIDTH / 2, cursorY + kickerH / 2 + 1);
  ctx.restore();

  cursorY += kickerH + 24;

  // Main Album Title (textBaseline middle on each line center)
  ctx.save();
  ctx.font = `600 44px ${fontSans}`;
  ctx.fillStyle = '#faf6fc';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  for (const line of mainTitleLines) {
    ctx.fillText(line, STORY_WIDTH / 2, cursorY + mainTitleLineH / 2);
    cursorY += mainTitleLineH;
  }
  ctx.restore();

  cursorY += 10;

  // Main Artist & Year
  ctx.save();
  ctx.font = `500 27px ${fontSans}`;
  ctx.fillStyle = '#d7c7de';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  if (mainSubLines[0]) {
    ctx.fillText(mainSubLines[0], STORY_WIDTH / 2, cursorY + 16);
  }
  ctx.restore();

  cursorY += 32;

  // Main Genres
  if (visibleGenreRows.length > 0) {
    cursorY += 24;
    ctx.save();
    ctx.font = `600 20px ${fontSans}`;
    for (const row of visibleGenreRows) {
      const rowTotalW =
        row.reduce((sum, c) => sum + c.w, 0) + Math.max(0, row.length - 1) * chipGap;
      let chipX = STORY_WIDTH / 2 - rowTotalW / 2;

      for (const chip of row) {
        traceRoundedRect(ctx, chipX, cursorY, chip.w, chipH, 999);
        ctx.fillStyle = 'rgba(56, 188, 189, 0.18)';
        ctx.fill();

        ctx.fillStyle = '#d7f8f8';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(chip.label, chipX + chip.w / 2, cursorY + chipH / 2 + 1);
        chipX += chip.w + chipGap;
      }
      cursorY += chipH + chipGap;
    }
    ctx.restore();
  }

  // 5. Draw Alternatives Section (compact, centered content inside each card)
  if (altLayouts.length > 0) {
    const altLabelY = mainCardY + mainCardH + sectionGap + 18;
    const altCardY = mainCardY + mainCardH + sectionGap + altLabelSpace;

    ctx.save();
    ctx.font = `600 22px ${fontSans}`;
    ctx.fillStyle = '#d7c7de';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(
      mainAlbum.isOriginalMain ? 'SUGESTÕES ALTERNATIVAS' : 'OUTRAS SUGESTÕES DO DIA',
      64,
      altLabelY
    );
    ctx.restore();

    altLayouts.forEach((layout, idx) => {
      const cardX = 64 + idx * (altCardW + gap);
      drawGlassCard(ctx, cardX, altCardY, altCardW, altCardH, null);

      const coverX = Math.round(cardX + (altCardW - altCoverSize) / 2);
      const coverY = altCardY + altPadY;
      drawRoundedCover(ctx, altCovers[idx] ?? null, coverX, coverY, altCoverSize, 16, false);

      // Center metadata vertically inside the card area below the cover
      const belowTop = coverY + altCoverSize;
      const belowHeight = altCardY + altCardH - belowTop;
      let textY = belowTop + Math.round((belowHeight - layout.textH) / 2);

      // Alt Title
      ctx.save();
      ctx.font = `600 26px ${fontSans}`;
      ctx.fillStyle = '#faf6fc';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      for (const line of layout.titleLines) {
        ctx.fillText(line, cardX + altCardW / 2, textY + altTitleLineH / 2);
        textY += altTitleLineH;
      }
      ctx.restore();

      textY += 6;

      // Alt Artist
      ctx.save();
      ctx.font = `500 21px ${fontSans}`;
      ctx.fillStyle = '#d7c7de';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      if (layout.artistLines[0]) {
        ctx.fillText(layout.artistLines[0], cardX + altCardW / 2, textY + 13);
      }
      ctx.restore();
      textY += 26;

      // Alt Year
      if (layout.yearText) {
        ctx.save();
        ctx.font = `600 20px ${fontSans}`;
        ctx.fillStyle = '#38bcbd';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(layout.yearText, cardX + altCardW / 2, textY + 13);
        ctx.restore();
      }
    });
  }

  // 6. Footer with GitHub Pages URL (uppercase, right-aligned, matching header font size)
  ctx.save();
  ctx.font = `500 22px ${fontSans}`;
  ctx.fillStyle = 'rgba(215, 199, 222, 0.7)';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  ctx.fillText(STORY_SITE_URL.toUpperCase(), STORY_WIDTH - 64, 1870);
  ctx.restore();

  const dataUrl = canvas.toDataURL('image/jpeg', 0.93);
  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (b) => {
        if (b) resolve(b);
        else reject(new Error('Não foi possível gerar o arquivo JPG.'));
      },
      'image/jpeg',
      0.93
    );
  });

  return {
    blob,
    dataUrl,
    fileName: buildStoryFileName(rec.date),
  };
}
