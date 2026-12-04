import {
  DailyRecommendation,
  OtherAlbumItem,
  ProfileSnapshot,
  ProfileSource,
  SpotifyFinalist,
} from './types';

function estimateFallbackCritical(f: SpotifyFinalist): number {
  // Caution cap <= 15 when external critical consensus isn't verified
  if (f.popularity >= 70) return 15;
  if (f.popularity >= 45) return 14;
  return 13;
}

export function buildFallbackRecommendation(
  finalists: SpotifyFinalist[],
  options: {
    spotifyUserId?: string;
    profileSnapshot: ProfileSnapshot;
    profileSource: ProfileSource;
    profileLabel: string;
    otherAlbums: OtherAlbumItem[];
    dateIso?: string;
  }
): DailyRecommendation {
  const currentYear = new Date().getUTCFullYear();
  const ranked = [...finalists].sort((a, b) => {
    const scoreA = a.prelimScores.prelimTotal + estimateFallbackCritical(a);
    const scoreB = b.prelimScores.prelimTotal + estimateFallbackCritical(b);
    return scoreB - scoreA;
  });

  const unheardRanked = ranked.filter((f) => f.isUnheard);
  const main = unheardRanked[0] ?? ranked[0];
  const usedArtists = new Set([main.artists[0]?.toLowerCase() ?? '']);
  const remaining = ranked.filter((f) => !usedArtists.has(f.artists[0]?.toLowerCase() ?? ''));
  const remainingUnheard = remaining.filter((f) => f.isUnheard);
  const remainingHeard = remaining.filter((f) => !f.isUnheard);

  const mainIsRecent = (main.releaseYear ?? currentYear) >= currentYear - 10;
  const pickAlt = (pool: SpotifyFinalist[]) =>
    (mainIsRecent
      ? pool.find((f) => f.releaseYear !== null && f.releaseYear < currentYear - 12)
      : undefined) ??
    pool.find((f) => f.isFusion) ??
    pool[0];

  const firstAlt = pickAlt(remainingUnheard) ?? pickAlt(remainingHeard);

  const alternatives: SpotifyFinalist[] = [];
  if (firstAlt) {
    alternatives.push(firstAlt);
    usedArtists.add(firstAlt.artists[0]?.toLowerCase() ?? '');
  }
  const secondAlt =
    remainingUnheard.find((f) => !usedArtists.has(f.artists[0]?.toLowerCase() ?? '')) ??
    remainingHeard.find((f) => !usedArtists.has(f.artists[0]?.toLowerCase() ?? ''));
  if (secondAlt) alternatives.push(secondAlt);

  const mainCrit = estimateFallbackCritical(main);
  const mainTotal = main.prelimScores.prelimTotal + mainCrit;
  const now = new Date();
  const dateStr = options.dateIso ?? now.toISOString().slice(0, 10);

  const mainArtistsStr = main.artists.join(', ');
  const genresStr = main.genres.slice(0, 3).join(', ') || 'estética autoral';
  const top7d = options.profileSnapshot.top7dGenres.slice(0, 2).join(' e ');
  const topLong = options.profileSnapshot.topLongTermGenres.slice(0, 2).join(' e ');

  return {
    id: `aotd-${now.getTime()}`,
    date: dateStr,
    generatedAt: now.toISOString(),
    spotifyUserId: options.spotifyUserId,
    profileSource: options.profileSource,
    profileLabel: options.profileLabel,
    profileSnapshot: options.profileSnapshot,
    mainAlbum: {
      albumId: main.albumId,
      title: main.title,
      artists: main.artists,
      genres: main.genres,
      releaseYear: main.releaseYear,
      totalTracks: main.totalTracks,
      coverUrl: main.coverUrl,
      spotifyUrl: main.spotifyUrl,
      spotifyAlbumId: main.albumId,
      isNewArtist: main.isNewArtist,
      criticalSources: 'Catálogo Spotify · Modo determinístico (teto de cautela)',
      scores: {
        genreFusionAffinity: main.prelimScores.genreFusionAffinity,
        genreFusionNote: main.prelimScores.genreFusionNote,
        criticalAcclaim: mainCrit,
        criticalNote:
          'Sem curadoria crítica externa ativa; aplicado teto de cautela de até 15/30 pts conforme rubrica.',
        contemporaneity: main.prelimScores.contemporaneity,
        contemporaneityNote: main.prelimScores.contemporaneityNote,
        novelty: main.prelimScores.novelty,
        noveltyNote: main.prelimScores.noveltyNote,
        total: mainTotal,
      },
      albumBriefing: `${main.title}${main.releaseYear ? ` (${main.releaseYear})` : ''} é um álbum de estúdio com ${main.totalTracks} faixas lançado por ${mainArtistsStr}. O disco transita por ${genresStr}, oferecendo uma audição coesa do início ao fim.`,
      artistBriefing: `${mainArtistsStr} atua dentro da cena de ${genresStr}. ${
        main.isNewArtist
          ? 'Ainda não constava no seu perfil recente ou de longo prazo, representando uma descoberta direta.'
          : 'Já faz parte do seu universo musical, com este trabalho ainda inédito na sua rotação.'
      }`,
      profileConnection:
        top7d && topLong
          ? `Conecta sua escuta recente em ${top7d} com sua base de longo prazo em ${topLong}.`
          : main.prelimScores.genreFusionNote,
      otherAlbums: options.otherAlbums,
    },
    alternatives: alternatives.map((alt) => {
      const crit = estimateFallbackCritical(alt);
      const total = alt.prelimScores.prelimTotal + crit;
      const altArtists = alt.artists.join(', ');
      return {
        albumId: alt.albumId,
        title: alt.title,
        artists: alt.artists,
        genres: alt.genres,
        releaseYear: alt.releaseYear,
        coverUrl: alt.coverUrl,
        spotifyUrl: alt.spotifyUrl,
        spotifyAlbumId: alt.albumId,
        isNewArtist: alt.isNewArtist,
        criticalSources: 'Catálogo Spotify',
        scores: { total },
        rationale:
          alt.releaseYear !== null && alt.releaseYear < currentYear - 12
            ? `Contraponto clássico de ${alt.releaseYear} alinhado aos seus gêneros.`
            : alt.isFusion
              ? `Fusão estilística entre ${alt.genres.slice(0, 2).join(' + ') || 'gêneros do perfil'}.`
              : `Alternativa de alta afinidade (${total}/100) com ${alt.genres.slice(0, 2).join(' e ') || 'seu perfil'}.`,
        miniBriefing: `${alt.title}${alt.releaseYear ? ` (${alt.releaseYear})` : ''} de ${altArtists} reúne ${alt.totalTracks} faixas em torno de ${alt.genres.slice(0, 3).join(', ') || 'sonoridade autoral'}.`,
      };
    }),
  };
}
