import { deleteFile, getFile, headFile, putFile } from './api/files';
import { createFolder, deleteFolder } from './api/folders';
import { listFolder } from './api/list';
import { abortUpload, completeUpload, createUpload, uploadPart } from './api/multipart';
import { cleanup } from './expiry';
import { type ApiContext, error, HttpError, json, toErrorResponse, userEmail } from './http';
import { decodePath, validateFileKey, validateFolderKey } from './keys';

export default {
	fetch(request, env, ctx): Promise<Response> {
		return handle(request, env, ctx);
	},

	/** Hourly cron (SPEC section 6, layer 2). */
	async scheduled(_controller, env, _ctx): Promise<void> {
		await cleanup(env);
	},
} satisfies ExportedHandler<Env>;

/** The fetch handler with an injectable clock; tests call it directly to move `now`. */
export async function handle(request: Request, env: Env, exec: ExecutionContext, now = Date.now()): Promise<Response> {
	try {
		return await route({ request, env, exec, url: new URL(request.url), now });
	} catch (err) {
		return toErrorResponse(err);
	}
}

/** Methods each route answers; anything else is 405. */
const ALLOWED = {
	list: ['GET'],
	whoami: ['GET'],
	file: ['GET', 'HEAD', 'PUT', 'DELETE'],
	folder: ['POST', 'DELETE'],
	'mpu/create': ['POST'],
	'mpu/part': ['PUT'],
	'mpu/complete': ['POST'],
	'mpu/abort': ['POST'],
} as const satisfies Record<string, readonly string[]>;

type RouteName = keyof typeof ALLOWED;

/** Routes whose whole path is fixed: /api/<name>. */
const EXACT = new Set<RouteName>(['list', 'whoami', 'mpu/create', 'mpu/part', 'mpu/complete', 'mpu/abort']);

const WRITE_METHODS = new Set(['PUT', 'POST', 'DELETE']);

/** Split an API path into its route and the (still percent-encoded) key after it. */
function matchRoute(pathname: string): { name: RouteName; rest: string } | null {
	const exact = pathname.slice('/api/'.length) as RouteName;
	if (pathname.startsWith('/api/') && EXACT.has(exact)) return { name: exact, rest: '' };
	if (pathname.startsWith('/api/file/')) return { name: 'file', rest: pathname.slice('/api/file/'.length) };
	if (pathname.startsWith('/api/folder/')) return { name: 'folder', rest: pathname.slice('/api/folder/'.length) };
	return null;
}

async function route(c: ApiContext): Promise<Response> {
	// TODO(access-jwt): validate the Cf-Access-Jwt-Assertion header here (out of scope for v1, SPEC section 9).
	const { request, env, url } = c;
	const method = request.method;

	// No cross-site writes (SPEC section 9). Browsers always send Sec-Fetch-Site; curl and tests don't.
	const site = request.headers.get('Sec-Fetch-Site');
	if (WRITE_METHODS.has(method) && site !== null && site !== 'same-origin') {
		throw new HttpError('forbidden', 'Cross-site requests may not modify files');
	}

	const match = matchRoute(url.pathname);
	if (match === null) return error('not_found', `No route for ${method} ${url.pathname}`);
	const { name, rest } = match;

	switch (`${method} ${name}`) {
		case 'GET list':
			return listFolder(c);
		case 'GET whoami':
			return json({ email: userEmail(request) });
		case 'GET file':
			return getFile(c, validateFileKey(decodePath(rest)));
		case 'HEAD file':
			return headFile(c, validateFileKey(decodePath(rest)));
		case 'PUT file':
			return putFile(c, validateFileKey(decodePath(rest)));
		case 'DELETE file':
			return deleteFile(env, validateFileKey(decodePath(rest)));
		case 'POST folder':
			return createFolder(env, validateFolderKey(decodePath(rest)));
		case 'DELETE folder':
			return deleteFolder(env, validateFolderKey(decodePath(rest)));
		case 'POST mpu/create':
			return createUpload(c);
		case 'PUT mpu/part':
			return uploadPart(c);
		case 'POST mpu/complete':
			return completeUpload(c);
		case 'POST mpu/abort':
			return abortUpload(c);
		default:
			return error('method_not_allowed', `${method} is not allowed here`, { Allow: ALLOWED[name].join(', ') });
	}
}
