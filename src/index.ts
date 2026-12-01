import { deleteFile, getFile, headFile, putFile } from './api/files';
import { createFolder, deleteFolder } from './api/folders';
import { listFolder } from './api/list';
import { error, HttpError, json, toErrorResponse, userEmail } from './http';
import { decodePath, validateFileKey, validateFolderKey } from './keys';

export default {
	async fetch(request, env, ctx): Promise<Response> {
		try {
			return await route(request, env, ctx);
		} catch (err) {
			return toErrorResponse(err);
		}
	},
} satisfies ExportedHandler<Env>;

type RouteName = 'list' | 'whoami' | 'file' | 'folder';

/** Methods each route answers; anything else is 405. */
const ALLOWED: Record<RouteName, string[]> = {
	list: ['GET'],
	whoami: ['GET'],
	file: ['GET', 'HEAD', 'PUT', 'DELETE'],
	folder: ['POST', 'DELETE'],
};

const WRITE_METHODS = new Set(['PUT', 'POST', 'DELETE']);

/** Split an API path into its route and the (still percent-encoded) key after it. */
function matchRoute(pathname: string): { name: RouteName; rest: string } | null {
	if (pathname === '/api/list') return { name: 'list', rest: '' };
	if (pathname === '/api/whoami') return { name: 'whoami', rest: '' };
	if (pathname.startsWith('/api/file/')) return { name: 'file', rest: pathname.slice('/api/file/'.length) };
	if (pathname.startsWith('/api/folder/')) return { name: 'folder', rest: pathname.slice('/api/folder/'.length) };
	return null;
}

async function route(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
	// TODO(access-jwt): validate the Cf-Access-Jwt-Assertion header here (out of scope for v1, SPEC section 9).
	const url = new URL(request.url);
	const method = request.method;

	// No cross-site writes (SPEC section 9). Browsers always send Sec-Fetch-Site; curl and tests don't.
	const site = request.headers.get('Sec-Fetch-Site');
	if (WRITE_METHODS.has(method) && site !== null && site !== 'same-origin') {
		throw new HttpError('forbidden', 'Cross-site requests may not modify files');
	}

	const match = matchRoute(url.pathname);
	if (match === null) return error('not_found', `No route for ${method} ${url.pathname}`);
	const { name, rest } = match;
	const inline = url.searchParams.get('inline') === '1';

	switch (`${method} ${name}`) {
		case 'GET list':
			return listFolder(env, url);
		case 'GET whoami':
			return json({ email: userEmail(request) });
		case 'GET file':
			return getFile(request, env, validateFileKey(decodePath(rest)), inline);
		case 'HEAD file':
			return headFile(env, validateFileKey(decodePath(rest)), inline);
		case 'PUT file':
			return putFile(request, env, validateFileKey(decodePath(rest)), url);
		case 'DELETE file':
			return deleteFile(env, validateFileKey(decodePath(rest)));
		case 'POST folder':
			return createFolder(env, validateFolderKey(decodePath(rest)));
		case 'DELETE folder':
			return deleteFolder(env, validateFolderKey(decodePath(rest)));
		default:
			return error('method_not_allowed', `${method} is not allowed here`, { Allow: ALLOWED[name].join(', ') });
	}
}
