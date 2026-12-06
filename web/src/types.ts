export type ProfileSource = 'spotify_oauth';

export interface ScoreBreakdown {
  genreFusionAffinity: number; // max 40
  genreFusionNote: string;
  criticalAcclaim: number; // max 30
  criticalNote: string;
  contemporaneity: number; // max 15
  contemporaneityNote: string;
  novelty: number; // max 15
  noveltyNote: string;
  total: number; // 0..100
}

export interface OtherAlbumItem {
  albumId: string;
  title: string;
  releaseYear: number | string;
  coverUrl?: string;
  spotifyUrl: string;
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
  activeDaysCount?: number;
}

export interface DailyRecommendation {
  id: string;
  date: string; // YYYY-MM-DD
  generatedAt: string; // ISO
  spotifyUserId?: string;
  profileSource: ProfileSource;
  profileLabel: string;
  profileSnapshot: ProfileSnapshot;
  mainAlbum: RecommendedAlbum;
  alternatives: AlternativeAlbum[];
}

export type AllowlistTicketStatus =
  | 'queued'
  | 'processing'
  | 'removing_oldest'
  | 'adding_user'
  | 'ready'
  | 'failed';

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
  serverNow?: string;
  completedAt?: string;
  errorMessage?: string;
}

export interface AllowlistServiceStatus {
  daemonOnline: boolean;
  queueLength: number;
  maxQueueSize: number;
  allowlistCount: number | null;
  dailyLimit?: number;
  dailyAddedCount?: number;
  dailyRemaining?: number;
  dailyLimitReached?: boolean;
  dailyResetAt?: string;
}
