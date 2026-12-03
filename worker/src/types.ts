export interface Env {
  AOTD_STORE?: KVNamespace;
  GEMINI_API_KEY?: string;
  GEMINI_MODEL?: string;
  ALLOWED_ORIGINS?: string;
}

export type ProfileSource = 'spotify_oauth';

export interface UserArtistSeed {
  name: string;
  mbid?: string;
  genres: string[];
  playCount: number;
}

export interface RecommendRequest {
  source?: ProfileSource;
  spotifyAccessToken?: string;
  excludedAlbumIds?: string[];
  excludedAlbumKeys?: string[];
}

export interface OtherAlbumItem {
  albumId: string;
  title: string;
  releaseYear: number | string;
  coverUrl?: string;
  spotifyUrl: string;
}

export interface ScoreBreakdown {
  genreFusionAffinity: number;
  genreFusionNote: string;
  criticalAcclaim: number;
  criticalNote: string;
  contemporaneity: number;
  contemporaneityNote: string;
  novelty: number;
  noveltyNote: string;
  total: number;
}

export interface RecommendedAlbum {
  albumId: string;
  title: string;
  artists: string[];
  genres: string[];
  releaseYear: number | null;
  totalTracks?: number;
  coverUrl: string;
  fallbackCoverUrl?: string;
  spotifyUrl: string;
  spotifyAlbumId?: string;
  isNewArtist: boolean;
  criticalSources: string;
  scores: ScoreBreakdown;
  albumBriefing: string;
  artistBriefing: string;
  profileConnection: string;
  otherAlbums?: OtherAlbumItem[];
}

export interface AlternativeAlbum {
  albumId: string;
  title: string;
  artists: string[];
  genres: string[];
  releaseYear: number | null;
  coverUrl: string;
  fallbackCoverUrl?: string;
  spotifyUrl: string;
  spotifyAlbumId?: string;
  isNewArtist: boolean;
  criticalSources: string;
  scores: {
    total: number;
  };
  rationale: string;
  miniBriefing: string;
}

export interface ProfileSnapshot {
  top7dGenres: string[];
  topLongTermGenres: string[];
  frequentGenrePairs: [string, string][];
}

export interface DailyRecommendation {
  id: string;
  date: string;
  generatedAt: string;
  spotifyUserId?: string;
  profileSource: ProfileSource;
  profileLabel: string;
  profileSnapshot: ProfileSnapshot;
  mainAlbum: RecommendedAlbum;
  alternatives: AlternativeAlbum[];
}

export interface OAuthProfileData {
  userId: string;
  label: string;
  plays7dCount: number;
  sparse7dFallback: boolean;
  recentArtists: UserArtistSeed[];
  longTermArtists: UserArtistSeed[];
  familiarArtistIds: string[];
  knownArtistNames: string[];
  excludedAlbumIds: Set<string>;
  excludedAlbumKeys: Set<string>;
  weights7d: Record<string, number>;
  weightsLong: Record<string, number>;
  frequentGenrePairs: [string, string][];
  profileSnapshot: ProfileSnapshot;
  excludedSampleTitles: string[];
}

export interface GeminiAlbumProposal {
  artist: string;
  title: string;
  year?: number;
  angle?: string;
}

export interface SpotifyFinalist {
  albumId: string;
  title: string;
  artists: string[];
  primaryArtistId: string;
  genres: string[];
  matchedGenres: string[];
  isFusion: boolean;
  releaseYear: number | null;
  totalTracks: number;
  coverUrl: string;
  spotifyUrl: string;
  popularity: number;
  isNewArtist: boolean;
  isUnheard: boolean;
  prelimScores: {
    genreFusionAffinity: number;
    genreFusionNote: string;
    contemporaneity: number;
    contemporaneityNote: string;
    novelty: number;
    noveltyNote: string;
    prelimTotal: number;
  };
}
