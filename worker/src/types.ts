export interface Env {
  AOTD_STORE?: KVNamespace;
  GEMINI_API_KEY?: string;
  GEMINI_MODEL?: string;
  GEMINI_PROPOSE_MODEL?: string;
  GEMINI_CURATE_MODEL?: string;
  ALLOWED_ORIGINS?: string;
  ALLOWLIST_ADMIN_TOKEN?: string;
  ALLOWLIST_TZ_OFFSET_MINUTES?: string;
  ALLOWLIST_INITIAL_EXHAUSTED_DATE?: string;
  GITHUB_DISPATCH_TOKEN?: string;
  GITHUB_REPO?: string;
  GITHUB_WORKFLOW_FILE?: string;
  GITHUB_WORKFLOW_REF?: string;
}

export type AllowlistTicketStatus =
  | 'queued'
  | 'processing'
  | 'removing_oldest'
  | 'adding_user'
  | 'ready'
  | 'failed';

export interface AllowlistEntry {
  id: string;
  name: string;
  email: string;
  createdAt: string;
  status: AllowlistTicketStatus;
  notifyByEmail: boolean;
  emailSent: boolean;
  fastTrack: boolean;
  countedInDailyQuota?: boolean;
  startedAt?: string;
  removeAt?: string;
  addAt?: string;
  addedAt?: string;
  readyAt?: string;
  completedAt?: string;
  errorMessage?: string;
}

export interface DaemonHeartbeat {
  online: boolean;
  lastSeenAt: string | null;
  reason?: string;
  allowlistCount?: number;
  lastDispatchedAt?: string | null;
}

export interface AllowlistDailyQuota {
  date: string;
  count: number;
}

export interface AllowlistState {
  queue: AllowlistEntry[];
  recent: AllowlistEntry[];
  daemon: DaemonHeartbeat;
  dailyQuota: AllowlistDailyQuota;
}

export interface AllowlistTicketView {
  id: string;
  name: string;
  email: string;
  status: AllowlistTicketStatus;
  position: number;
  queueLength: number;
  daemonOnline: boolean;
  notifyByEmail: boolean;
  emailSent: boolean;
  fastTrack: boolean;
  createdAt: string;
  startedAt?: string;
  removeAt?: string;
  addAt?: string;
  addedAt?: string;
  readyAt?: string;
  estimatedReadyAt?: string;
  serverNow: string;
  completedAt?: string;
  errorMessage?: string;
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
  tzOffsetMinutes?: number;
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

export interface RecentPlayEntry {
  playedAt: string;
  trackId: string;
  artists: Array<{ id: string; name: string }>;
  album?: { id?: string; name?: string; artists?: Array<{ name?: string }> };
}

export interface DominantGenreStat {
  genre: string;
  plays: number;
  sharePct: number;
  distinctDays: number;
  distinctArtists: number;
  inLongTerm: boolean;
  groundedScore: number;
}

export interface ProfileSnapshot {
  top7dGenres: string[];
  topLongTermGenres: string[];
  frequentGenrePairs: [string, string][];
  activeDaysCount?: number;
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
  activeDaysCount: number;
  sparse7dFallback: boolean;
  recentArtists: UserArtistSeed[];
  longTermArtists: UserArtistSeed[];
  familiarArtistIds: string[];
  knownArtistNames: string[];
  excludedAlbumIds: Set<string>;
  excludedAlbumKeys: Set<string>;
  weights7d: Record<string, number>;
  weightsLong: Record<string, number>;
  dominant7dGenres: string[];
  dominant7dGenreStats: DominantGenreStat[];
  filteredNoiseGenresCount: number;
  mergedRecentPlays: RecentPlayEntry[];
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
