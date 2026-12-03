import { OpenAPIRoute, OpenAPIRouteSchema } from "chanfana";
import { z } from "zod";
import { LyricsService } from "../services/LyricsService";
import { AppContext } from "../types";
import { matchesAnySecret, verifyTurnstileToken, verifyJwt, jwtFailureMessage } from "../auth";

export class RevalidateCache extends OpenAPIRoute {
    schema: OpenAPIRouteSchema = {
        summary: "Revalidate Cache",
        tags: ["Cache"],
        security: [
            { apiKeyAuth: [] },
            { turnstileAuth: [] },
            { bearerAuth: [] }
        ],
        request: {
            query: z.object({
                videoId: z.string(),
                song: z.string().optional(),
                artist: z.string().optional(),
                album: z.string().optional(),
                duration: z.string().optional(),
                alwaysFetchMetadata: z.string().optional(),
                useLrcLib: z.string().optional(),
                token: z.string().optional().describe("JWT token (alternative to Authorization header)"),
            }),
        },
        responses: {
            "200": {
                description: "Cache Revalidated",
                content: {
                    "application/json": {
                        schema: z.object({
                            success: z.boolean(),
                            videoId: z.string(),
                            status: z.any()
                        })
                    }
                }
            },
            "403": { description: "Unauthorized" },
            "400": { description: "Bad Request" }
        }
    };

    async handle(c: AppContext) {
        const env = c.env;
        const request = c.req.raw;
        const url = new URL(request.url);
        const queryToken = url.searchParams.get('token');

        if (!(env.BYPASS_AUTH === "true")) {
            const adminKeys = env.ADMIN_KEYS ? env.ADMIN_KEYS.split(',') : [];
            const apiKey = request.headers.get('x-admin-key');
            const turnstileToken = request.headers.get("turnstile-token");
            const authHeader = request.headers.get('Authorization');

            let isAuthorized = false;
            const failures: { method: string; reason: string; message?: string }[] = [];

            // 1. Check Admin Key
            if (apiKey) {
                if (await matchesAnySecret(apiKey, adminKeys)) {
                    isAuthorized = true;
                } else {
                    failures.push({ method: 'admin_key', reason: 'invalid_admin_key' });
                }
            }

            // 2. Check Turnstile Token
            if (!isAuthorized && turnstileToken) {
                if (await verifyTurnstileToken(turnstileToken, env.TURNSTILE_SECRET_KEY)) {
                    isAuthorized = true;
                } else {
                    failures.push({ method: 'turnstile', reason: 'invalid_turnstile_token' });
                }
            }

            // 3. Check JWT
            if (!isAuthorized) {
                let token = '';
                if (authHeader && authHeader.startsWith('Bearer ')) {
                    token = authHeader.substring(7);
                } else if (queryToken) {
                    token = queryToken;
                }

                if (token) {
                    const result = await verifyJwt(token, env.JWT_SECRET, request.headers.get("CF-Connecting-IP") || "");
                    if (result.valid) {
                        isAuthorized = true;
                    } else {
                        failures.push({ method: 'jwt', reason: result.reason, message: jwtFailureMessage(result.reason) });
                    }
                }
            }

            if (!isAuthorized) {
                if (failures.length === 0) {
                    return c.json({ error: 'Unauthorized', reason: 'no_credentials_provided' }, 403);
                }
                return c.json({ error: 'Unauthorized', failures }, 403);
            }
        }


        const data = await this.getValidatedData<any>();
        const videoId = data.query?.videoId;

        if (!videoId) return c.json({ error: "Missing videoId" }, 400);

        const service = new LyricsService(env);
        try {
            const queryParams = new URLSearchParams();
            for (const [key, value] of Object.entries(data.query)) {
                if (value !== undefined) {
                    queryParams.set(key, String(value));
                }
            }
            const result = await service.revalidateLyrics(queryParams);

            // Clear the Cloudflare Cache for this videoId to ensure next fetch gets fresh data
            const cache = caches.default;
            const cacheUrl = new URL(request.url);
            cacheUrl.searchParams.delete('token');
            
            cacheUrl.pathname = "/lyrics"; // Clear /lyrics
            await cache.delete(cacheUrl.toString());
            cacheUrl.pathname = "/v2/lyrics"; // Clear /v2/lyrics
            await cache.delete(cacheUrl.toString());

            return c.json(result);
        } catch (e: any) {
            console.error(e);
            return c.json({ success: false, error: e.message || "Internal Error" }, 500);
        }
    }
}
