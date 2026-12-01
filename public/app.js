// @ts-check
// FileShare page: folder listing, uploads, deletes. No framework; all API logic lives in lib.js.
import {
	ApiError,
	breadcrumbs,
	call,
	countFolder,
	encodeKeyPath,
	formatExpiry,
	formatSize,
	hashForPrefix,
	isTemporary,
	prefixFromHash,
	TMP_PREFIX,
	TTL_OPTIONS,
	uploadFile,
} from './lib.js';

/** @typedef {{ key: string, name: string }} Folder */
/** @typedef {{ key: string, name: string, size: number, uploaded: string, contentType: string, expiresAt: number | null, uploadedBy: string }} FileItem */
/** @typedef {{ prefix: string, folders: Folder[], files: FileItem[], cursor: string | null }} ListPage */

/** @template {HTMLElement} [T=HTMLElement] @param {string} id @returns {T} */
const byId = (id) => /** @type {T} */ (document.getElementById(id));

const dom = {
	user: byId('user'),
	breadcrumbs: byId('breadcrumbs'),
	uploadButton: byId('upload-button'),
	fileInput: /** @type {HTMLInputElement} */ (byId('file-input')),
	expires: /** @type {HTMLSelectElement} */ (byId('expires')),
	newFolder: byId('new-folder-button'),
	tmpNote: byId('tmp-note'),
	banner: byId('banner'),
	bannerText: byId('banner-text'),
	bannerClose: byId('banner-close'),
	dropZone: byId('drop-zone'),
	rows: byId('rows'),
	empty: byId('empty'),
	loading: byId('loading'),
	loadMore: /** @type {HTMLButtonElement} */ (byId('load-more')),
	uploads: byId('uploads'),
	uploadList: byId('upload-list'),
};

const state = {
	prefix: '',
	/** @type {string | null} */
	cursor: null,
	/** Keys already rendered, so pages added by "Load more" never repeat a row. */
	seen: new Set(),
	/** Bumped on every load so a slow response for an old folder is ignored. */
	generation: 0,
};

// --- Transport ----------------------------------------------------------------------------------

/** XMLHttpRequest rather than fetch, because only XHR reports upload progress. @type {import('./lib.js').Send} */
function send({ method, url, body, json, headers = {}, onProgress, signal }) {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) return reject(signal.reason);
		const xhr = new XMLHttpRequest();
		xhr.open(method, url);
		for (const [name, value] of Object.entries(headers)) xhr.setRequestHeader(name, value);
		/** @type {Blob | string | null} */
		let payload = body ?? null;
		if (json !== undefined) {
			xhr.setRequestHeader('Content-Type', 'application/json');
			payload = JSON.stringify(json);
		}
		if (onProgress) xhr.upload.addEventListener('progress', (e) => onProgress(e.loaded));
		const onAbort = () => xhr.abort();
		signal?.addEventListener('abort', onAbort, { once: true });
		xhr.addEventListener('loadend', () => signal?.removeEventListener('abort', onAbort));
		xhr.addEventListener('load', () => {
			let data = null;
			try {
				data = xhr.responseText ? JSON.parse(xhr.responseText) : null;
			} catch {
				// Not JSON (e.g. an HTML error page from the edge); call() falls back to the status.
			}
			resolve({ status: xhr.status, data });
		});
		xhr.addEventListener('error', () => resolve({ status: 0, data: null }));
		xhr.addEventListener('abort', () => reject(signal?.reason ?? new DOMException('Upload cancelled', 'AbortError')));
		xhr.send(payload);
	});
}

// --- Small DOM helpers --------------------------------------------------------------------------

/**
 * @template {keyof HTMLElementTagNameMap} K
 * @param {K} tag
 * @param {Record<string, string>} [attrs]
 * @param {(Node | string)[]} [children]
 * @returns {HTMLElementTagNameMap[K]}
 */
function h(tag, attrs = {}, children = []) {
	const node = document.createElement(tag);
	for (const [name, value] of Object.entries(attrs)) {
		if (name === 'class') node.className = value;
		else node.setAttribute(name, value);
	}
	node.append(...children);
	return node;
}

const ICONS = {
	folder: 'M3 6.5A1.5 1.5 0 0 1 4.5 5h4l2 2h9A1.5 1.5 0 0 1 21 8.5v9a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5z',
	file: 'M6 3h8l4 4v14H6zM14 3v4h4',
};

/** @param {keyof typeof ICONS} name */
function icon(name) {
	const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
	svg.setAttribute('viewBox', '0 0 24 24');
	svg.setAttribute('aria-hidden', 'true');
	svg.setAttribute('class', `icon icon-${name}`);
	const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
	path.setAttribute('d', ICONS[name]);
	svg.append(path);
	return svg;
}

/** @param {unknown} err */
function errorMessage(err) {
	return err instanceof Error ? err.message : String(err);
}

/** @param {unknown} err */
function isAbort(err) {
	return err instanceof DOMException && err.name === 'AbortError';
}

/** @param {string} message */
function showError(message) {
	dom.bannerText.textContent = message;
	dom.banner.hidden = false;
}

function clearError() {
	dom.banner.hidden = true;
	dom.bannerText.textContent = '';
}

/** The ttl currently chosen in the Expires dropdown. */
function selectedTtl() {
	return dom.expires.value === '' ? null : Number(dom.expires.value);
}

// --- Listing ------------------------------------------------------------------------------------

/** @param {string} prefix @param {string | null} cursor @returns {Promise<ListPage>} */
function fetchPage(prefix, cursor) {
	const query = new URLSearchParams({ prefix });
	if (cursor) query.set('cursor', cursor);
	return call(send, { method: 'GET', url: `/api/list?${query}` });
}

/**
 * Show a folder. Navigating clears the table at once; a refresh of the same folder keeps the old
 * rows until the new page arrives, so it doesn't flicker.
 * @param {string} prefix
 */
async function load(prefix) {
	const generation = ++state.generation;
	const refresh = prefix === state.prefix && dom.rows.childElementCount > 0;
	state.prefix = prefix;
	renderBreadcrumbs(prefix);
	dom.tmpNote.hidden = !isTemporary(prefix);
	if (!refresh) {
		dom.rows.replaceChildren();
		dom.empty.hidden = true;
		dom.loadMore.hidden = true;
		dom.loading.hidden = false;
	}
	try {
		const page = await fetchPage(prefix, null);
		if (generation !== state.generation) return;
		state.seen.clear();
		dom.rows.replaceChildren();
		render(page);
	} catch (err) {
		if (generation !== state.generation) return;
		showError(errorMessage(err));
		if (err instanceof ApiError && err.code === 'invalid_path' && prefix !== '') location.hash = '#/';
	} finally {
		if (generation === state.generation) dom.loading.hidden = true;
	}
}

async function loadMore() {
	if (!state.cursor) return;
	const generation = state.generation;
	dom.loadMore.disabled = true;
	try {
		const page = await fetchPage(state.prefix, state.cursor);
		if (generation === state.generation) render(page);
	} catch (err) {
		showError(errorMessage(err));
	} finally {
		dom.loadMore.disabled = false;
	}
}

/** @param {ListPage} page */
function render(page) {
	const folders = /** @type {(Folder & { virtual?: boolean })[]} */ ([...page.folders]);
	// tmp/ is always offered at the root, even before anything has been put in it.
	if (page.prefix === '' && !state.seen.has(TMP_PREFIX) && !folders.some((f) => f.key === TMP_PREFIX)) {
		folders.push({ key: TMP_PREFIX, name: 'tmp', virtual: true });
		folders.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
	}
	const now = Date.now();
	for (const folder of folders) {
		if (state.seen.has(folder.key)) continue;
		state.seen.add(folder.key);
		dom.rows.append(folderRow(folder));
	}
	for (const file of page.files) {
		if (state.seen.has(file.key)) continue;
		state.seen.add(file.key);
		dom.rows.append(fileRow(file, now));
	}
	state.cursor = page.cursor;
	dom.loadMore.hidden = !page.cursor;
	dom.empty.hidden = dom.rows.childElementCount > 0;
}

/** @param {string} prefix */
function renderBreadcrumbs(prefix) {
	const trail = breadcrumbs(prefix);
	dom.breadcrumbs.replaceChildren(
		...trail.map((crumb, i) =>
			h('li', {}, [
				i === trail.length - 1
					? h('span', { 'aria-current': 'page' }, [crumb.name])
					: h('a', { href: hashForPrefix(crumb.prefix) }, [crumb.name]),
			]),
		),
	);
}

/**
 * The actions cell: inline buttons on wide screens, a ⋯ menu on narrow ones (CSS picks one).
 * @param {string} label accessible name of the item, e.g. "report.pdf"
 * @param {(() => HTMLElement)[]} makeActions
 */
function actionsCell(label, makeActions) {
	const inline = h('span', { class: 'inline-actions' }, makeActions.map((make) => make()));
	const menu = h('details', { class: 'menu' }, [
		h('summary', { 'aria-label': `Actions for ${label}`, title: 'Actions' }, ['⋯']),
		h('div', { class: 'menu-items' }, makeActions.map((make) => make())),
	]);
	return h('td', { class: 'actions' }, [inline, menu]);
}

/** @param {Folder & { virtual?: boolean }} folder */
function folderRow(folder) {
	const name = h('td', { class: 'name' }, [h('a', { href: hashForPrefix(folder.key) }, [icon('folder'), h('span', {}, [folder.name])])]);
	if (folder.key === TMP_PREFIX) name.append(h('span', { class: 'label' }, ['Temporary (auto-deletes after 30 days)']));
	const actions = folder.virtual
		? h('td', { class: 'actions' })
		: actionsCell(`folder ${folder.name}`, [
				() => {
					const button = h('button', { type: 'button', class: 'link danger', 'aria-label': `Delete folder ${folder.name}` }, ['Delete']);
					button.addEventListener('click', () => deleteFolder(folder, button));
					return button;
				},
			]);
	return h('tr', { class: 'folder' }, [
		name,
		h('td', { class: 'num' }, ['—']),
		h('td', { class: 'wide' }, ['—']),
		h('td', { class: 'wide' }, ['—']),
		actions,
	]);
}

/** @param {FileItem} file @param {number} now */
function fileRow(file, now) {
	const href = `/api/file/${encodeKeyPath(file.key)}`;
	const uploaded = new Date(file.uploaded);
	const expires = h('td', { class: 'wide' }, [formatExpiry(file.expiresAt, now)]);
	if (file.expiresAt !== null) expires.title = new Date(file.expiresAt).toLocaleString();
	return h('tr', {}, [
		h('td', { class: 'name' }, [h('a', { href, download: file.name }, [icon('file'), h('span', {}, [file.name])])]),
		h('td', { class: 'num' }, [formatSize(file.size)]),
		h('td', { class: 'wide' }, [
			h('time', { datetime: file.uploaded, title: file.uploadedBy ? `Uploaded by ${file.uploadedBy}` : '' }, [uploaded.toLocaleString()]),
		]),
		expires,
		actionsCell(file.name, [
			() => h('a', { href, download: file.name, class: 'link', 'aria-label': `Download ${file.name}` }, ['Download']),
			() => {
				const button = h('button', { type: 'button', class: 'link danger', 'aria-label': `Delete ${file.name}` }, ['Delete']);
				button.addEventListener('click', () => deleteFile(file, button));
				return button;
			},
		]),
	]);
}

// --- Folder and file actions --------------------------------------------------------------------

/** @param {FileItem} file @param {HTMLButtonElement} button */
async function deleteFile(file, button) {
	if (!confirm(`Delete "${file.name}"?`)) return;
	button.disabled = true;
	try {
		await call(send, { method: 'DELETE', url: `/api/file/${encodeKeyPath(file.key)}` });
		await load(state.prefix);
	} catch (err) {
		showError(errorMessage(err));
		button.disabled = false;
	}
}

/** @param {Folder} folder @param {HTMLButtonElement} button */
async function deleteFolder(folder, button) {
	button.disabled = true;
	try {
		const { count, capped } = await countFolder(send, folder.key);
		const what = count === 0 ? 'It is empty.' : `${capped ? 'More than ' : ''}${count.toLocaleString()} item${count === 1 ? '' : 's'} inside will be deleted.`;
		if (!confirm(`Delete folder "${folder.name}"? ${what}`)) return;
		await call(send, { method: 'DELETE', url: `/api/folder/${encodeKeyPath(folder.key)}` });
		await load(state.prefix);
	} catch (err) {
		showError(errorMessage(err));
	} finally {
		button.disabled = false;
	}
}

async function newFolder() {
	const input = prompt('New folder name');
	if (input === null) return;
	const name = input.trim();
	if (name === '' || name.includes('/') || name === '.' || name === '..') {
		showError('Folder names cannot be empty, ".", ".." or contain "/".');
		return;
	}
	try {
		await call(send, { method: 'POST', url: `/api/folder/${encodeKeyPath(`${state.prefix}${name}/`)}` });
		await load(state.prefix);
	} catch (err) {
		showError(errorMessage(err));
	}
}

// --- Uploads ------------------------------------------------------------------------------------

/**
 * @typedef {{
 *   file: File,
 *   prefix: string,
 *   ttl: number | null,
 *   controller: AbortController,
 *   row: HTMLLIElement,
 *   progress: HTMLProgressElement,
 *   status: HTMLElement,
 *   button: HTMLButtonElement,
 * }} UploadJob
 */

/** @type {UploadJob[]} */
const queue = [];
let pumping = false;

/** @param {Iterable<File>} files */
function enqueue(files) {
	for (const file of files) {
		const job = createJob(file);
		queue.push(job);
		dom.uploadList.append(job.row);
	}
	dom.uploads.hidden = dom.uploadList.childElementCount === 0;
	void pump();
}

/** @param {File} file @returns {UploadJob} */
function createJob(file) {
	const progress = h('progress', { max: '100', value: '0', 'aria-label': `Upload progress for ${file.name}` });
	const status = h('span', { class: 'upload-status' }, ['Waiting']);
	const button = h('button', { type: 'button', class: 'icon', 'aria-label': `Cancel upload of ${file.name}` }, ['×']);
	const row = h('li', { class: 'upload' }, [h('span', { class: 'upload-name', title: file.name }, [file.name]), progress, status, button]);
	/** @type {UploadJob} */
	const job = { file, prefix: state.prefix, ttl: selectedTtl(), controller: new AbortController(), row, progress, status, button };
	button.addEventListener('click', () => {
		if (job.controller.signal.aborted || job.row.classList.contains('finished')) return removeJob(job);
		job.controller.abort();
		const waiting = queue.indexOf(job);
		if (waiting !== -1) {
			queue.splice(waiting, 1);
			removeJob(job);
		}
	});
	return job;
}

/** One file at a time; each multipart upload already runs three parts in parallel. */
async function pump() {
	if (pumping) return;
	pumping = true;
	try {
		for (let job = queue.shift(); job; job = queue.shift()) await runJob(job, false);
	} finally {
		pumping = false;
	}
}

/** @param {UploadJob} job @param {boolean} overwrite */
async function runJob(job, overwrite) {
	if (job.controller.signal.aborted) return removeJob(job);
	job.status.textContent = '0%';
	try {
		await uploadFile(
			send,
			{ blob: job.file, key: `${job.prefix}${job.file.name}`, ttl: job.ttl, overwrite, contentType: job.file.type, originalName: job.file.name },
			{
				signal: job.controller.signal,
				onProgress: (loaded, total) => {
					const percent = total === 0 ? 100 : Math.floor((loaded / total) * 100);
					job.progress.value = percent;
					job.status.textContent = `${percent}%`;
				},
			},
		);
		job.progress.value = 100;
		finishJob(job, 'Done');
		setTimeout(() => removeJob(job), 3000);
		if (job.prefix === state.prefix) await load(state.prefix);
	} catch (err) {
		if (isAbort(err) || job.controller.signal.aborted) return removeJob(job);
		if (err instanceof ApiError && err.status === 409 && !overwrite) {
			if (confirm(`"${job.file.name}" already exists. Replace existing file?`)) return runJob(job, true);
			return removeJob(job);
		}
		finishJob(job, `Failed: ${errorMessage(err)}`);
		job.row.classList.add('failed');
		showError(`Upload of "${job.file.name}" failed: ${errorMessage(err)}`);
	}
}

/** @param {UploadJob} job @param {string} text */
function finishJob(job, text) {
	job.status.textContent = text;
	job.row.classList.add('finished');
	job.button.setAttribute('aria-label', `Dismiss ${job.file.name}`);
}

/** @param {UploadJob} job */
function removeJob(job) {
	job.row.remove();
	dom.uploads.hidden = dom.uploadList.childElementCount === 0;
}

// --- Drag and drop ------------------------------------------------------------------------------

/** @param {DragEvent} event */
function carriesFiles(event) {
	return event.dataTransfer?.types.includes('Files') ?? false;
}

let dragDepth = 0;

dom.dropZone.addEventListener('dragenter', (event) => {
	if (!carriesFiles(event)) return;
	event.preventDefault();
	dragDepth++;
	dom.dropZone.classList.add('dragging');
});

dom.dropZone.addEventListener('dragover', (event) => {
	if (!carriesFiles(event) || !event.dataTransfer) return;
	event.preventDefault();
	event.dataTransfer.dropEffect = 'copy';
});

dom.dropZone.addEventListener('dragleave', () => {
	dragDepth = Math.max(0, dragDepth - 1);
	if (dragDepth === 0) dom.dropZone.classList.remove('dragging');
});

dom.dropZone.addEventListener('drop', (event) => {
	if (!carriesFiles(event) || !event.dataTransfer) return;
	event.preventDefault();
	dragDepth = 0;
	dom.dropZone.classList.remove('dragging');
	/** @type {File[]} */
	const files = [];
	let skippedFolders = 0;
	for (const item of event.dataTransfer.items) {
		if (item.kind !== 'file') continue;
		if (item.webkitGetAsEntry?.()?.isDirectory) {
			skippedFolders++;
			continue;
		}
		const file = item.getAsFile();
		if (file) files.push(file);
	}
	if (skippedFolders > 0) showError('Folders can’t be uploaded by dropping them; drop the files inside instead.');
	if (files.length > 0) enqueue(files);
});

// A file dropped outside the list must not make the browser navigate away from the page.
for (const type of /** @type {const} */ (['dragover', 'drop'])) {
	window.addEventListener(type, (event) => {
		if (carriesFiles(event)) event.preventDefault();
	});
}

// --- Wiring -------------------------------------------------------------------------------------

for (const option of TTL_OPTIONS) {
	dom.expires.append(h('option', { value: option.ttl === null ? '' : String(option.ttl) }, [option.label]));
}

dom.uploadButton.addEventListener('click', () => dom.fileInput.click());
dom.fileInput.addEventListener('change', () => {
	if (dom.fileInput.files && dom.fileInput.files.length > 0) enqueue([...dom.fileInput.files]);
	dom.fileInput.value = '';
});
dom.newFolder.addEventListener('click', () => void newFolder());
dom.loadMore.addEventListener('click', () => void loadMore());
dom.bannerClose.addEventListener('click', clearError);

// Only one ⋯ menu open at a time; clicking elsewhere or pressing Escape closes it.
document.addEventListener('click', (event) => {
	for (const menu of document.querySelectorAll('details.menu[open]')) {
		if (!menu.contains(/** @type {Node} */ (event.target))) menu.removeAttribute('open');
	}
});
document.addEventListener('keydown', (event) => {
	if (event.key !== 'Escape') return;
	for (const menu of document.querySelectorAll('details.menu[open]')) {
		menu.removeAttribute('open');
		/** @type {HTMLElement | null} */ (menu.querySelector('summary'))?.focus();
	}
});

window.addEventListener('hashchange', () => void load(prefixFromHash(location.hash)));

call(send, { method: 'GET', url: '/api/whoami' })
	.then((/** @type {{ email: string | null }} */ { email }) => {
		if (email) {
			dom.user.textContent = email;
			dom.user.hidden = false;
		}
	})
	.catch(() => {});

void load(prefixFromHash(location.hash));
