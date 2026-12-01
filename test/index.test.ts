import { SELF } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';

describe('router', () => {
	it('returns a JSON 404 for unknown API routes', async () => {
		const res = await SELF.fetch('https://files.example.com/api/nope');
		expect(res.status).toBe(404);
		expect(await res.json()).toEqual({ error: 'not_found', message: 'No route for GET /api/nope' });
	});
});
