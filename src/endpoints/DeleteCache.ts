import { OpenAPIRoute, OpenAPIRouteSchema } from "chanfana";
import { z } from "zod";
import { CacheService } from "../services/CacheService";
import { AppContext } from "../types";
import { matchesAnySecret, verifyTurnstileToken } from "../auth";

export class DeleteCache extends OpenAPIRoute {
    schema: OpenAPIRouteSchema = {
        summary: "Delete Cache",
        tags: ["Cache"],
        security: [
            { apiKeyAuth: [] },
            { turnstileAuth: [] }
        ],
        request: {
            query: z.object({
                videoId: z.string()
            }),
        },
        responses: {
            "200": {
                description: "Cache Deleted",
                content: {
                    "application/json": {
                        schema: z.object({
                            success: z.boolean()
                        })
                    }
                }
            },
            "403": { description: "Unauthorized" }
        }
    };

    async handle(c: AppContext) {
        const env = c.env;
        const request = c.req.raw;

        if (!(env.BYPASS_AUTH === "true")) {
            const adminKeys = env.ADMIN_KEYS ? env.ADMIN_KEYS.split(',') : [];
            const apiKey = request.headers.get('x-admin-key');
            const turnstileToken = null; // request.headers.get("turnstile-token");

            let isAuthorized = false;
            const failures: { method: string; reason: string }[] = [];

            if (apiKey) {
                if (await matchesAnySecret(apiKey, adminKeys)) {
                    isAuthorized = true;
                } else {
                    failures.push({ method: 'admin_key', reason: 'invalid_admin_key' });
                }
            }

            if (!isAuthorized && turnstileToken) {
                if (await verifyTurnstileToken(turnstileToken, c.env.TURNSTILE_SECRET_KEY)) {
                    isAuthorized = true;
                } else {
                    failures.push({ method: 'turnstile', reason: 'invalid_turnstile_token' });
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

        const cacheService = new CacheService(env);

        await cacheService.deleteCache(videoId);

        return c.json({ success: true });
    }
}
