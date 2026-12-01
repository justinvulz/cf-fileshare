import { isExpired } from '../expiry';
import { type ApiContext, json } from '../http';
import { baseName, SYSTEM_PREFIX, validatePrefix } from '../keys';
import { fileInfo } from './files';

export interface FolderInfo {
	key: string;
	name: string;
}

const collator = new Intl.Collator('en', { sensitivity: 'base' });

/** Case-insensitive by name, with a case-sensitive tie-break so the order is stable. */
function byName(a: { name: string }, b: { name: string }): number {
	return collator.compare(a.name, b.name) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
}

export async function listFolder(c: ApiContext): Promise<Response> {
	const prefix = validatePrefix(c.url.searchParams.get('prefix') ?? '');
	const cursor = c.url.searchParams.get('cursor') || undefined;

	const page = await c.env.BUCKET.list({ prefix, delimiter: '/', cursor, include: ['customMetadata', 'httpMetadata'] });

	const folders: FolderInfo[] = page.delimitedPrefixes
		.filter((key) => !key.startsWith(SYSTEM_PREFIX))
		.map((key) => ({ key, name: baseName(key) }))
		.sort(byName);

	const files = page.objects
		.filter((obj) => obj.key !== prefix) // the folder's own marker
		.filter((obj) => !isExpired(obj.customMetadata, c.now))
		.map(fileInfo)
		.sort(byName);

	return json({ prefix, folders, files, cursor: page.truncated ? page.cursor : null });
}
