import { env, createExecutionContext, waitOnExecutionContext, SELF } from 'cloudflare:test';
import { describe, it, expect } from 'vitest';
import worker from '../src/index';

describe('worker', () => {
	it('serves the API docs at the root (unit style)', async () => {
		const ctx = createExecutionContext();
		const response = await worker.fetch(new Request('http://example.com/'), env as any, ctx);
		await waitOnExecutionContext(ctx);
		expect(response.status).toBe(200);
		expect(response.headers.get('Content-Type')).toContain('text/html');
	});

	it('serves the OpenAPI schema (integration style)', async () => {
		const response = await SELF.fetch('https://example.com/openapi.json');
		expect(response.status).toBe(200);
		const schema = await response.json() as { paths: Record<string, unknown> };
		expect(Object.keys(schema.paths)).toEqual(expect.arrayContaining(['/v2/lyrics', '/unison/invalidate', '/unison/refresh']));
	});

	it('lets YouTube Music send the Unison session header to /v2/lyrics', async () => {
		const response = await SELF.fetch('https://example.com/v2/lyrics', {
			method: 'OPTIONS',
			headers: {
				Origin: 'https://music.youtube.com',
				'Access-Control-Request-Method': 'POST',
				'Access-Control-Request-Headers': 'x-unison-session',
			},
		});
		expect(response.headers.get('Access-Control-Allow-Origin')).toBe('https://music.youtube.com');
		expect(response.headers.get('Access-Control-Allow-Headers')?.toLowerCase()).toContain('x-unison-session');
	});
});
