import { json } from '../http';
import { baseName } from '../keys';

/** R2's limit for both list pages and multi-key deletes. */
const BATCH = 1000;

/** Write the zero-byte marker that keeps an empty folder visible. Idempotent. */
export async function createFolder(env: Env, key: string): Promise<Response> {
	await env.BUCKET.put(key, null);
	return json({ key, name: baseName(key) }, 201);
}

/** Delete every object under the folder, including its marker, in batches of up to 1,000 keys. */
export async function deleteFolder(env: Env, key: string): Promise<Response> {
	let deleted = 0;
	let cursor: string | undefined;
	do {
		const page = await env.BUCKET.list({ prefix: key, cursor, limit: BATCH });
		const keys = page.objects.map((obj) => obj.key);
		if (keys.length > 0) {
			await env.BUCKET.delete(keys);
			deleted += keys.length;
		}
		cursor = page.truncated ? page.cursor : undefined;
	} while (cursor);
	return json({ deleted });
}
