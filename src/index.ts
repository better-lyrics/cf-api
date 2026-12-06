import { fromHono, ApiException } from "chanfana";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { Lyrics } from "./endpoints/Lyrics";
import { LyricsV2 } from "./endpoints/LyricsV2";
import { VerifyTurnstile } from "./endpoints/VerifyTurnstile";
import { DeleteCache } from "./endpoints/DeleteCache";
import { RevalidateCache } from "./endpoints/RevalidateCache";
import { UnisonInvalidate } from "./endpoints/UnisonInvalidate";
import { UnisonRefresh } from "./endpoints/UnisonRefresh";
import { flushObservability, runWithObservability } from "./observability";
import { Spicy } from "./providers/Spicy";
import { Unison, UNISON_SESSION_HEADER } from "./providers/Unison";
import { PARTNER_KEY_HEADER, purgeOldPartnerUsage, sendQueuedInvalidations } from "./partners";
import { Ranking } from "./providers/Ranking";
import { Env } from "./types";

const app = new Hono<{ Bindings: Env }>();

app.use('*', (c, next) => {
    const allowedOrigins = c.env.ALLOWED_ORIGINS ? c.env.ALLOWED_ORIGINS.split(',') : ['https://music.youtube.com', 'https://lrclibup.boidu.dev'];
    return cors({
        origin: allowedOrigins,
        allowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
        allowHeaders: ['Authorization', 'Content-Type', 'x-admin-key', 'turnstile-token', UNISON_SESSION_HEADER],
        exposeHeaders: ['Content-Length'],
        maxAge: 86400,
        credentials: true,
    })(c, next);
});

app.onError((err, c) => {
    if (err instanceof ApiException) {
        return c.json(
            { success: false, errors: err.buildResponse() },
            err.status as any,
        );
    }

    console.error("Global error handler caught:", err);
    return c.json(
        {
            success: false,
            errors: [{ code: 7000, message: "Internal Server Error" }],
        },
        500,
    );
});

// Setup OpenAPI registry
const openapi = fromHono(app, {
    docs_url: "/",
    schema: {
        info: {
            title: "Better Lyrics API",
            version: "1.0",
            description: "API for fetching synchronized lyrics from multiple sources.",
        },
    },
});

openapi.registry.registerComponent("securitySchemes", "bearerAuth", {
    type: "http",
    scheme: "bearer",
    bearerFormat: "JWT",
});
openapi.registry.registerComponent("securitySchemes", "apiKeyAuth", {
    type: "apiKey",
    in: "header",
    name: "x-admin-key",
});
openapi.registry.registerComponent("securitySchemes", "partnerKeyAuth", {
    type: "apiKey",
    in: "header",
    name: PARTNER_KEY_HEADER,
});
openapi.registry.registerComponent("securitySchemes", "turnstileAuth", {
    type: "apiKey",
    in: "header",
    name: "turnstile-token",
});

openapi.get("/lyrics", Lyrics);
openapi.post("/v2/lyrics", LyricsV2);
openapi.post("/verify-turnstile", VerifyTurnstile);
openapi.post("/revalidate", RevalidateCache);
openapi.delete("/cache", DeleteCache);
openapi.post("/unison/invalidate", UnisonInvalidate);
openapi.post("/unison/refresh", UnisonRefresh);

// Manual route for assets
app.get("/challenge", (c) => {
    return c.env.ASSETS.fetch(c.req.raw);
});

export default {
    fetch: async (request: Request, env: Env, ctx: ExecutionContext) => {
        return runWithObservability(async () => {
            try {
                // Use D1 sessions to enable read replicas and sequential consistency
                const sessionDB = 'withSession' in env.DB ? env.DB.withSession() : env.DB;
                const sessionEnv: Env = { ...env, DB: sessionDB };

                return await app.fetch(request, sessionEnv, ctx);
            } finally {
                ctx.waitUntil(flushObservability());
            }
        });
    },
    scheduled: async (controller: ScheduledController, env: Env, ctx: ExecutionContext) => {
        if (controller.cron === "*/10 * * * *") {
            ctx.waitUntil(sendQueuedInvalidations(env).then(run => console.log(JSON.stringify({ partnerInvalidations: run }))));
            return;
        }
        ctx.waitUntil(new Spicy(env).purgeExpired().then(deleted => console.log(JSON.stringify({ spicyPurgedRows: deleted }))));
        ctx.waitUntil(new Unison(env).purgeExpired().then(deleted => console.log(JSON.stringify({ unisonPurgedRows: deleted }))));
        ctx.waitUntil(purgeOldPartnerUsage(env));
        // Caught so a failure (such as ranking_cache missing because the code deployed before its migration) is
        // logged instead of rejecting unhandled.
        ctx.waitUntil(new Ranking(env).purgeExpired()
            .then(deleted => console.log(JSON.stringify({ rankingPurgedRows: deleted })))
            .catch(e => console.error(JSON.stringify({ rankingPurgeError: e?.message ?? String(e) }))));
    }
};
