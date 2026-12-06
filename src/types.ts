import { z } from "zod";
import { Context } from "hono";

export const LyricsResponseSchema = z.object({
  song: z.string().nullable(),
  artist: z.string().nullable(),
  album: z.string().nullable(),
  duration: z.string().nullable(),
  parsedSongAndArtist: z.string().nullable(),
  videoId: z.string().nullable(),
  description: z.string().nullable(),
  lrclibSyncedLyrics: z.any().nullable(),
  lrclibPlainLyrics: z.any().nullable(),
  goLyricsApiTtml: z.any().nullable(),
  qqLyricsApiLyrics: z.any().nullable(),
  kugouLyricsApiLyrics: z.any().nullable(),
});

export type LyricsResponse = z.infer<typeof LyricsResponseSchema>;

export type RankingSyncType = "syllable" | "word" | "line" | "unsynced";
export type RankingConfidence = "low" | "medium" | "high";

/** One provider entry (a lyric fingerprint) in a Unison ranking. */
export interface RankingEntry {
  fingerprint: string;
  providers: string[];
  syncType: RankingSyncType;
  lineCount: number;
  rank: number;
  voteScore: number;
  effectiveScore: number;
  voteCount: number;
  /** The effective number of votes behind effectiveScore, (Σw)² / Σw²; the vote term's n. */
  effectiveVotes?: number;
  upvotes?: number;
  downvotes?: number;
  confidence: RankingConfidence;
  proven: boolean;
  hidden: boolean;
  /** Personal payloads only. Shared copies never carry it. */
  userVote?: 1 | -1 | null;
}

/** The Unison primary lyric's place in a ranking. */
export interface RankingUnison {
  id: number;
  syncType: RankingSyncType;
  rank: number;
  voteScore: number;
  effectiveScore: number;
  voteCount: number;
  effectiveVotes?: number;
  upvotes?: number;
  downvotes?: number;
  confidence: RankingConfidence;
  proven: boolean;
  sealed: boolean;
}

/** The crowd ranking for one video, as Unison serves it from `/rankings` and `/lyrics?ranking=1`. */
export interface RankingPayload {
  schema: 1;
  videoId: string;
  /** Per-video counter that only goes up; 0 if never bumped. */
  version: number;
  priorsVersion: number;
  priors: Record<string, number>;
  w: number;
  voting: boolean;
  entries: RankingEntry[];
  unison: RankingUnison | null;
}

/** Data of the `ranking` SSE event, sent only when the request has `ranking=1`. */
export type RankingEventData =
  /** `shared` is the D1 copy, or a live lookup made without the caller's Unison key. */
  | { stage: 'shared', ranking: RankingPayload }
  | { stage: 'personal', ranking: RankingPayload }
  | { stage: 'personal', error: true };

export type StreamingEvent =
  | { type: 'metadata', data: Partial<LyricsResponse> }
  | { type: 'provider', data: { provider: string, results: any } }
  | { type: 'ranking', data: RankingEventData }
  | { type: 'error', data: { message: string } }
  | { type: 'done', data: Record<string, never> };

export interface Env extends Omit<Cloudflare.Env, "DB"> {
    DB: D1Database | D1DatabaseSession;
    REFETCH_THRESHOLD?: string; // seconds
    REFETCH_CHANCE?: string; // 0.0 to 1.0
    NEGATIVE_CACHE_TTL_LRCLIB?: string; // seconds
    NEGATIVE_WRITE_CHANCE?: string; // 0.0 to 1.0, how often a "no lyrics" answer is written to the negative cache
    BYPASS_AUTH: string;
    JWT_SECRET: string;
    ADMIN_KEYS: string;
    TURNSTILE_SECRET_KEY: string;
    GOOGLE_API_KEY: string;
    GO_API_KEY: string;
    SPICY_API_KEY: string;
    SPICY_TOKEN_API_KEY: string;
    UNISON_INVALIDATE_SECRET?: string;
    UNISON_REFRESH_SECRET?: string; // comma-separated, so a new secret can be added before the old one is removed
    UNISON_API_URL?: string;
    UNISON_API_KEY?: string; // sent as x-blyrics-api-key so Unison skips its per-IP read limit
    PARTNERS?: string; // JSON array of partner API keys, limits, and callbacks (see src/partners.ts)
    ALLOWED_ORIGINS: string;
    LYRICS_BUCKET: R2Bucket;
}

export type AppContext = Context<{ Bindings: Env }>;
