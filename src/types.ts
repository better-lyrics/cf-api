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

export type StreamingEvent =
  | { type: 'metadata', data: Partial<LyricsResponse> }
  | { type: 'provider', data: { provider: string, results: any } }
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
    UNISON_API_URL?: string;
    UNISON_API_KEY?: string; // sent as x-blyrics-api-key so Unison skips its per-IP read limit
    PARTNERS?: string; // JSON array of partner API keys, limits, and callbacks (see src/partners.ts)
    ALLOWED_ORIGINS: string;
    LYRICS_BUCKET: R2Bucket;
}

export type AppContext = Context<{ Bindings: Env }>;
