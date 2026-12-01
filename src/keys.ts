import { HttpError } from './http';

/** R2's key limit, in UTF-8 bytes. */
export const MAX_KEY_BYTES = 1024;

/** Reserved for the Worker's own state (cleanup cursor); never user-visible. */
export const SYSTEM_PREFIX = '.sys/';

const CONTROL = /\p{Cc}/u; // U+0000–U+001F and U+007F–U+009F, including NUL
const encoder = new TextEncoder();

function invalid(message: string): never {
	throw new HttpError('invalid_path', message);
}

/**
 * URL-decode a path taken from the request URL, exactly once.
 * Values from the query string or a JSON body are already decoded and must not go through this.
 */
export function decodePath(raw: string): string {
	try {
		return decodeURIComponent(raw);
	} catch {
		invalid('Path is not valid percent-encoding');
	}
}

/** Checks shared by file and folder keys (SPEC section 4). Returns the key without its leading "/". */
function check(path: string, kind: 'file' | 'folder'): string {
	const key = path.startsWith('/') ? path.slice(1) : path;

	if (key === '') invalid('Path is empty');
	if (!key.isWellFormed()) invalid('Path is not valid Unicode');
	if (encoder.encode(key).byteLength > MAX_KEY_BYTES) invalid(`Path is longer than ${MAX_KEY_BYTES} bytes`);
	if (key.includes('\\')) invalid('Path must not contain a backslash');
	if (CONTROL.test(key)) invalid('Path must not contain control characters');

	const isFolder = key.endsWith('/');
	if (kind === 'file' && isFolder) invalid('File path must not end with "/"');
	if (kind === 'folder' && !isFolder) invalid('Folder path must end with "/"');

	const body = isFolder ? key.slice(0, -1) : key;
	for (const segment of body.split('/')) {
		if (segment === '') invalid('Path must not contain empty segments');
		if (segment === '.' || segment === '..') invalid('Path must not contain "." or ".." segments');
	}

	if (key.startsWith(SYSTEM_PREFIX)) invalid(`Paths under "${SYSTEM_PREFIX}" are reserved`);

	return key;
}

/** Validate and normalise a file key, e.g. "/projects/2026/report.pdf" → "projects/2026/report.pdf". */
export function validateFileKey(path: string): string {
	return check(path, 'file');
}

/** Validate and normalise a folder key, which must end in "/". The root ("") is not a folder key. */
export function validateFolderKey(path: string): string {
	return check(path, 'folder');
}

/** Last path segment: "a/b/report.pdf" → "report.pdf", "a/b/" → "b". */
export function baseName(key: string): string {
	const trimmed = key.endsWith('/') ? key.slice(0, -1) : key;
	return trimmed.slice(trimmed.lastIndexOf('/') + 1);
}

/** A listing prefix: "" (the root) or a valid folder key. */
export function validatePrefix(prefix: string): string {
	return prefix === '' ? '' : validateFolderKey(prefix);
}
