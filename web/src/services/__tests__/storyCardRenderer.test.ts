import { describe, expect, it } from 'vitest';
import { DailyRecommendation } from '../../types';
import {
  buildStoryFileName,
  buildStoryHeaderTitle,
  extractSpotifyDisplayName,
  isMobileDevice,
  resolveStoryAlbums,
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

  it('allows selecting main or either alternative as featured story album', () => {
    const rec: DailyRecommendation = {
      id: 'rec-1',
      date: '2026-12-04',
      generatedAt: '2026-12-04T12:00:00.000Z',
      profileSource: 'spotify_oauth',
      profileLabel: 'Spotify (Tester)',
      profileSnapshot: {
        top7dGenres: ['jazz'],
        topLongTermGenres: ['electronic'],
        frequentGenrePairs: [],
      },
      mainAlbum: {
        albumId: 'main-id',
        title: 'Main Album',
        artists: ['Main Artist'],
        genres: ['jazz'],
        releaseYear: 2024,
        coverUrl: 'https://i.scdn.co/main',
        spotifyUrl: 'https://open.spotify.com/album/main-id',
        isNewArtist: true,
        criticalSources: 'RYM 3.9',
        scores: {
          genreFusionAffinity: 36,
          genreFusionNote: 'ok',
          criticalAcclaim: 28,
          criticalNote: 'ok',
          contemporaneity: 15,
          contemporaneityNote: 'ok',
          novelty: 15,
          noveltyNote: 'ok',
          total: 94,
        },
        albumBriefing: 'b',
        artistBriefing: 'a',
        profileConnection: 'p',
      },
      alternatives: [
        {
          albumId: 'alt-1',
          title: 'First Alt',
          artists: ['Alt Artist 1'],
          genres: ['ambient'],
          releaseYear: 2022,
          coverUrl: 'https://i.scdn.co/alt1',
          spotifyUrl: 'https://open.spotify.com/album/alt-1',
          isNewArtist: true,
          criticalSources: 'AOTY 84',
          scores: { total: 89 },
          rationale: 'r1',
          miniBriefing: 'm1',
        },
        {
          albumId: 'alt-2',
          title: 'Second Alt',
          artists: ['Alt Artist 2'],
          genres: ['shoegaze'],
          releaseYear: 1994,
          coverUrl: 'https://i.scdn.co/alt2',
          spotifyUrl: 'https://open.spotify.com/album/alt-2',
          isNewArtist: true,
          criticalSources: 'RYM 4.1',
          scores: { total: 88 },
          rationale: 'r2',
          miniBriefing: 'm2',
        },
      ],
    };

    const def = resolveStoryAlbums(rec, 0);
    expect(def.featured.albumId).toBe('main-id');
    expect(def.featured.isOriginalMain).toBe(true);
    expect(def.secondary.map((a) => a.albumId)).toEqual(['alt-1', 'alt-2']);

    const alt1 = resolveStoryAlbums(rec, 1);
    expect(alt1.featured.albumId).toBe('alt-1');
    expect(alt1.featured.isOriginalMain).toBe(false);
    expect(alt1.secondary.map((a) => a.albumId)).toEqual(['main-id', 'alt-2']);

    const alt2 = resolveStoryAlbums(rec, 2);
    expect(alt2.featured.albumId).toBe('alt-2');
    expect(alt2.featured.isOriginalMain).toBe(false);
    expect(alt2.secondary.map((a) => a.albumId)).toEqual(['main-id', 'alt-1']);

    const outOfRange = resolveStoryAlbums(rec, 99);
    expect(outOfRange.featured.albumId).toBe('main-id');
  });
});
