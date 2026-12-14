import { OpenAPIRoute, OpenAPIRouteSchema } from "chanfana";
import { z } from "zod";
import { AppContext } from "../types";
import { isValidVideoId, Unison } from "../providers/Unison";
import { matchesAnySecret } from "../auth";
import { isRankingVersion, Ranking } from "../providers/Ranking";

const MAX_VIDEO_IDS = 500;

/**
 * The optional `versions` map: Unison's counter for each removed video. Every key must be one of the listed
 * ids and every value a non-negative integer; anything else is a malformed body. Returns undefined when the
 * map is absent, and null when it is malformed.
 */
function parseVersions(value: unknown, videoIds: unknown[]): Map<string, number> | undefined | null {
    if (value === undefined) return undefined;
    if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
    const listed = new Set(videoIds);
    const versions = new Map<string, number>();
    for (const [videoId, version] of Object.entries(value)) {
        if (!listed.has(videoId) || !isRankingVersion(version)) return null;
        versions.set(videoId, version);
    }
    return versions;
}

export class UnisonInvalidate extends OpenAPIRoute {
    schema: OpenAPIRouteSchema = {
        summary: "Invalidate cached Unison lookups",
        description: "Called by Unison whenever the lyrics it would serve for a video may have changed.",
        tags: ["Cache"],
        security: [
            {
                bearerAuth: [],
            },
        ],
        request: {
            body: {
                content: {
                    "application/json": {
                        schema: z.object({
                            videoIds: z.array(z.string()).max(MAX_VIDEO_IDS),
                            versions: z.record(z.number().int().nonnegative()).optional()
                                .describe("Unison's version for each removed video. The tombstone keeps the higher of it and the stored version, so an older refresh push can't undo the removal"),
                        }),
                    },
                },
            },
        },
        responses: {
            "200": {
                description: "Entries invalidated",
                content: {
                    "application/json": {
                        schema: z.object({ success: z.boolean(), invalidated: z.number() }),
                    },
                },
            },
            "400": { description: "Invalid body" },
            "403": { description: "Unauthorized" },
        },
    };

    async handle(c: AppContext) {
        const authorization = c.req.header("Authorization");
        const provided = authorization?.startsWith("Bearer ") ? authorization.slice(7).trim() : null;
        if (!(await matchesAnySecret(provided, [c.env.UNISON_INVALIDATE_SECRET]))) {
            return c.json({ success: false, error: "Unauthorized" }, 403);
        }

        const body = await c.req.json().catch(() => null) as { videoIds?: unknown, versions?: unknown } | null;
        if (!body || !Array.isArray(body.videoIds) || body.videoIds.length > MAX_VIDEO_IDS) {
            return c.json({ success: false, error: `videoIds must be an array of at most ${MAX_VIDEO_IDS} ids` }, 400);
        }
        const versions = parseVersions(body.versions, body.videoIds);
        if (versions === null) {
            return c.json({ success: false, error: "versions must map listed videoIds to non-negative integers" }, 400);
        }

        const videoIds = [...new Set(body.videoIds.filter(isValidVideoId))];
        if (videoIds.length > 0) {
            // The ranking names the Unison primary and hidden entries, so a removal drops both shared copies.
            const now = Date.now();
            await c.env.DB.batch([
                ...new Unison(c.env).invalidateStatements(videoIds, now, versions),
                new Ranking(c.env).invalidateStatement(videoIds, now, versions),
            ]);
        }

        return c.json({ success: true, invalidated: videoIds.length });
    }
}
