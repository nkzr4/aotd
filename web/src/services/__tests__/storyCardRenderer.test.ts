import { describe, expect, it } from 'vitest';
import {
  buildStoryFileName,
  buildStoryHeaderTitle,
  extractSpotifyDisplayName,
  isMobileDevice,
  STORY_HEIGHT,
  STORY_SITE_URL,
  STORY_WIDTH,
  wrapTextLines,
} from '../storyCardRenderer';

describe('storyCardRenderer helpers', () => {
  it('uses 1080x1920 Instagram Stories dimensions and safe file names', () => {
    expect(STORY_WIDTH).toBe(1080);
    expect(STORY_HEIGHT).toBe(1920);
    expect(buildStoryFileName('2026-12-03')).toBe('album-do-dia-2026-12-03.jpg');
    expect(buildStoryFileName('2026/12/03!')).toBe('album-do-dia-20261203.jpg');
  });

  it('wraps text lines and adds ellipsis when exceeding maxLines', () => {
    const measure = (s: string) => s.length * 10;
    const lines = wrapTextLines(
      'Endlessness Extended Super Deluxe Collectors Album Title',
      180,
      measure,
      2
    );
    expect(lines).toHaveLength(2);
    expect(lines[1].endsWith('…')).toBe(true);
    for (const line of lines) {
      expect(measure(line)).toBeLessThanOrEqual(180);
    }
  });

  it('detects mobile vs desktop user agents cleanly', () => {
    expect(
      isMobileDevice(
        'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15',
        5
      )
    ).toBe(true);
    expect(
      isMobileDevice('Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36', 5)
    ).toBe(true);
    expect(
      isMobileDevice('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/130.0.0.0', 0)
    ).toBe(false);
    expect(isMobileDevice('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', 0)).toBe(false);
    expect(isMobileDevice('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', 5)).toBe(true);
  });

  it('extracts Spotify display name and formats uppercase story header and site footer', () => {
    expect(STORY_SITE_URL).toBe('https://nkzr4.github.io/aotd/');
    expect(extractSpotifyDisplayName('Spotify (Nikolas)')).toBe('Nikolas');
    expect(buildStoryHeaderTitle('Spotify (Nikolas)')).toBe('ÁLBUM DO DIA DE NIKOLAS');
    expect(buildStoryHeaderTitle('Spotify (Conta Spotify)', 'Ana')).toBe('ÁLBUM DO DIA DE ANA');
    expect(buildStoryHeaderTitle('Spotify', null)).toBe('ÁLBUM DO DIA');
  });
});
