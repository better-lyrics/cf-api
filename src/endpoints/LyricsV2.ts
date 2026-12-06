import { OpenAPIRoute, OpenAPIRouteSchema } from "chanfana";
import { z } from "zod";
import { LyricsService } from "../services/LyricsService";
import { AppContext, StreamingEvent } from "../types";
import { observe } from "../observability";
import { verifyJwt, jwtFailureMessage } from "../auth";
import { checkPartnerLimits, findPartner, Partner, PARTNER_KEY_HEADER } from "../partners";
import {
    isValidVideoId,
    normalizeUnisonKeyId,
    normalizeUnisonSession,
    Unison,
    UnisonCaller,
    UNISON_SESSION_HEADER,
} from "../providers/Unison";
import { Ranking, RankingLiveRequest } from "../providers/Ranking";

export class LyricsV2 extends OpenAPIRoute {
    schema: OpenAPIRouteSchema = {
        summary: "Get Lyrics (Streaming v2)",
        tags: ["Lyrics"],
        security: [
            {
                bearerAuth: [],
            },
            {
                partnerKeyAuth: [],
            },
        ],
        request: {
            headers: z.object({
                [UNISON_SESSION_HEADER]: z.string().optional().describe("Caller's Unison session token (from Unison's POST /auth/session). Forwarded to Unison as a bearer, so the personal lookup and ranking include their votes"),
            }),
            body: {
                content: {
                    "application/x-www-form-urlencoded": {
                        schema: z.object({
                            videoId: z.string(),
                            song: z.string().optional(),
                            artist: z.string().optional(),
                            album: z.string().optional(),
                            duration: z.string().optional(),
                            alwaysFetchMetadata: z.string().optional(),
                            isrc: z.string().optional().describe("ISRC code (for Binimum provider)"),
                            unison: z.string().optional().describe("Set to 1 to stream Unison lyrics as `unison` provider events"),
                            unisonKeyId: z.string().optional().describe(`Caller's Unison key id. Used only without the ${UNISON_SESSION_HEADER} header: Unison then serves the caller's own lyric and exploration arm, but not their votes`),
                            ranking: z.string().optional().describe("Set to 1 to stream the crowd ranking as `ranking` events (shared, then personal)"),
                            explore: z.string().optional().describe("Set to `client` (with ranking=1) so Unison returns a cold challenger instead of exploring server-side"),
                            token: z.string().optional().describe(`JWT token. Required unless the request carries a partner key in the ${PARTNER_KEY_HEADER} header`),
                        })
                    }
                }
            }
        },
        responses: {
            "200": {
                description: "Streaming lyrics events",
                content: {
                    "text/event-stream": {
                        schema: z.string()
                    }
                }
            },
            "403": {
                description: "Unauthorized"
            },
            "429": {
                description: "Partner key over its per-minute or daily limit. Retry-After says when to try again"
            },
            "500": {
                description: "Internal Error"
            }
        }
    };

    async handle(c: AppContext) {
        const env = c.env;
        const request = c.req.raw;

        const form = await c.req.parseBody();
        const token = typeof form.token === 'string' ? form.token : '';
        const partnerKey = request.headers.get(PARTNER_KEY_HEADER);
        let partner: Partner | null = null;

        if (partnerKey !== null) {
            partner = await findPartner(env, partnerKey);
            if (!partner) {
                return c.json({ error: 'Invalid API key', reason: 'invalid_api_key' }, 403);
            }
            const limit = await checkPartnerLimits(env, partner);
            if (!limit.allowed) {
                observe({ partnerLimited: { partner: partner.id, reason: limit.reason } });
                return c.json(
                    { error: 'Rate limit exceeded', reason: limit.reason },
                    429,
                    { 'Retry-After': String(limit.retryAfter) },
                );
            }
            observe({ partner: partner.id });
        } else if (!(env.BYPASS_AUTH === "true")) {
            if (!token) {
                return c.json({ error: 'Authorization token missing', reason: 'missing_token' }, 403);
            }

            const result = await verifyJwt(token, env.JWT_SECRET, request.headers.get("CF-Connecting-IP") || "");
            if (!result.valid) {
                return c.json({ error: jwtFailureMessage(result.reason), reason: result.reason }, 403);
            }
        }

        const params = new URLSearchParams();
        for (const field of ['videoId', 'song', 'artist', 'album', 'duration', 'alwaysFetchMetadata', 'isrc']) {
            const value = form[field];
            if (typeof value === 'string') params.append(field, value);
        }

        const { readable, writable } = new TransformStream();
        const writer = writable.getWriter();
        const encoder = new TextEncoder();

        let writePromise = Promise.resolve();
        const sendEvent = (event: StreamingEvent) => {
            const chunk = `event: ${event.type}\ndata: ${JSON.stringify(event.data)}\n\n`;
            writePromise = writePromise.then(() => writer.write(encoder.encode(chunk))).catch(err => {
                console.error("Stream write error:", err);
                observe({ streamWriteError: err.message || String(err) });
            });
            return writePromise;
        };

        // Unison is personalized, so it runs beside the provider pipeline and never enters the cached result.
        // Its events may follow `done` (which marks the providers as finished); the stream closes once both are through.
        // The ranking works the same way, and rides on the Unison lookup when there is one, so it costs no extra call.
        const videoId = params.get('videoId');
        const validVideoId = isValidVideoId(videoId) ? videoId : null;
        // The token is never logged, and nothing it unlocks reaches a cache: Unison's answer only feeds
        // events, and the shared copies strip per-user fields.
        const caller: UnisonCaller = {
            session: normalizeUnisonSession(request.headers.get(UNISON_SESSION_HEADER)),
            keyId: normalizeUnisonKeyId(form.unisonKeyId),
        };
        const wantsRanking = form.ranking === '1' && validVideoId !== null;

        let unisonTask: Promise<void> = Promise.resolve();
        let rankingLive: RankingLiveRequest | null = null;
        if (form.unison === '1' && validVideoId) {
            const unison = new Unison(env);
            const live = unison.startLive(validVideoId, caller, wantsRanking
                ? { ranking: true, exploreClient: form.explore === 'client' }
                : {});
            if (wantsRanking) rankingLive = Ranking.fromUnisonLive(validVideoId, live, caller);
            unisonTask = unison.stream(
                validVideoId,
                caller,
                results => sendEvent({ type: 'provider', data: { provider: 'unison', results } }),
                promise => c.executionCtx.waitUntil(promise),
                live,
            ).catch(e => {
                console.error("Unison stream error:", e);
                observe({ unisonStreamError: e?.message ?? String(e) });
            });
        }

        let rankingTask: Promise<void> = Promise.resolve();
        if (wantsRanking && validVideoId) {
            const ranking = new Ranking(env);
            rankingTask = ranking.stream(
                validVideoId,
                rankingLive ?? ranking.startLive(validVideoId, caller),
                data => sendEvent({ type: 'ranking', data }),
                promise => c.executionCtx.waitUntil(promise),
            ).catch(e => {
                console.error("Ranking stream error:", e);
                observe({ rankingStreamError: e?.message ?? String(e) });
            });
        }

        const cacheUrl = new URL(request.url);
        cacheUrl.search = params.toString();
        const cacheKey = cacheUrl.toString();

        const cache = caches.default;
        // Partners keep their own cache and only ask on a miss or after an invalidation callback, so they
        // skip this per-location cache: it could hand back lyrics we just told them to drop.
        const cachedResponse = partner ? undefined : await cache.match(cacheKey);

        if (cachedResponse) {
             observe({ usingCachedLyrics: true, v2: true });
             const result = await cachedResponse.json() as any;
             // Use waitUntil to ensure the background process survives after returning the response
             c.executionCtx.waitUntil((async () => {
                try {
                    await sendEvent({ type: 'metadata', data: {
                        song: result.song,
                        artist: result.artist,
                        album: result.album,
                        duration: result.duration,
                        videoId: result.videoId
                    }});

                    if (result.lrclibSyncedLyrics || result.lrclibPlainLyrics) {
                        await sendEvent({ type: 'provider', data: {
                            provider: 'lrclib',
                            results: { synced: result.lrclibSyncedLyrics, plain: result.lrclibPlainLyrics }
                        }});
                    }
                    if (result.goLyricsApiLyrics) {
                        await sendEvent({ type: 'provider', data: { provider: 'golyrics', results: { lyrics: result.goLyricsApiLyrics } }});
                    }
                    if (result.qqLyricsApiLyrics) {
                        await sendEvent({ type: 'provider', data: { provider: 'qq', results: { lyrics: result.qqLyricsApiLyrics } }});
                    }
                    if (result.kugouLyricsApiLyrics) {
                        await sendEvent({ type: 'provider', data: { provider: 'kugou', results: { lyrics: result.kugouLyricsApiLyrics } }});
                    }
                    if (result.binimumLyrics) {
                        await sendEvent({ type: 'provider', data: { provider: 'binimum', results: { lyrics: result.binimumLyrics, timingType: result.binimumTimingType ?? null } }});
                    }
                    if (result.spicyLyrics) {
                        await sendEvent({ type: 'provider', data: { provider: 'spicy', results: { lyrics: result.spicyLyrics, timingType: result.spicyTimingType ?? null, attribution: result.spicyAttribution ?? null, fetchedAt: result.spicyFetchedAt ?? null } }});
                    }

                    await sendEvent({ type: 'done', data: {} });
                } catch (e) {
                    observe({ streamingCachedResponseError: e });
                    console.error("Error streaming cached response:", e);
                } finally {
                    await unisonTask;
                    await rankingTask;
                    await writePromise;
                    await writer.close();
                }
             })());

             return new Response(readable, {
                headers: {
                    "Content-Type": "text/event-stream",
                    "Cache-Control": "no-cache",
                    "Connection": "keep-alive",
                }
             });
        }

        observe({ usingCachedLyrics: false, v2: true });
        const service = new LyricsService(env);

        // Background process to fetch and stream
        c.executionCtx.waitUntil((async () => {
            try {
                const fullResult = await service.getLyricsStreaming(params, async (event) => {
                    await sendEvent(event);
                });

                if (fullResult) {
                    // Cache the full result for future requests (v1 or v2)
                    const cacheResponse = Response.json(fullResult);
                    if (fullResult.lrclibSyncedLyrics || fullResult.goLyricsApiLyrics || fullResult.qqLyricsApiLyrics || fullResult.kugouLyricsApiLyrics || fullResult.binimumLyrics || fullResult.spicyLyrics) {
                        cacheResponse.headers.set('Cache-control', 'public; max-age=1080');
                    } else {
                        cacheResponse.headers.set("Cache-control", "public; max-age=600");
                    }
                    c.executionCtx.waitUntil(cache.put(cacheKey, cacheResponse));
                }
            } catch (e: any) {
                console.error("Streaming error:", e);
                await sendEvent({ type: 'error', data: { message: e.message || "Internal Error" } });
            } finally {
                await unisonTask;
                await rankingTask;
                await writePromise;
                await writer.close();
            }
        })());

        return new Response(readable, {
            headers: {
                "Content-Type": "text/event-stream",
                "Cache-Control": "no-cache",
                "Connection": "keep-alive",
            }
        });
    }
}
