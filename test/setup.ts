import { env } from 'cloudflare:test';
import { afterEach } from 'vitest';

// Storage persists across tests in @cloudflare/vitest-plugin; start every test from an empty bucket.
// (cloudflare:test's reset() also works but floods stderr with Durable Object teardown logs.)
afterEach(async () => {
	let cursor: string | undefined;
	do {
		const page = await env.BUCKET.list({ cursor });
		if (page.objects.length > 0) await env.BUCKET.delete(page.objects.map((obj) => obj.key));
		cursor = page.truncated ? page.cursor : undefined;
	} while (cursor);
});
