# FileShare on Cloudflare Workers + R2 — Build Spec

Dec 1, 2026

## 1. Overview

Build a private, browser-based file share: one Cloudflare Worker serves a static web UI and a JSON API, and stores files in one R2 bucket. Files can be given a time-to-live and are deleted automatically when it runs out.

This spec is written for a coding agent working in a local repo. Follow it literally; where something is unspecified, choose the simplest option and note it in `DECISIONS.md`.

**Goals**

- Browse folders, upload, download, delete files and create folders from a web page.
- Per-file expiry chosen at upload (Never, 1 hour, 1 day, 7 days, 30 days).
- Expired files are unreachable immediately and physically deleted within 1 hour.
- Uploads up to 5 GB via multipart; files under 50 MB in a single request.
- One deploy command: `npx wrangler deploy`.

**Non-goals**

- No authentication or user accounts in the code. Cloudflare Access sits in front of the Worker and handles sign-in (section 9).
- No WebDAV, no public share links, no per-user permissions, no file previews or search in v1.

## 2. Architecture and stack

One Worker does everything: static assets for the UI, `/api/*` routes against R2, and an hourly `scheduled()` handler for cleanup. No Pages project, no database, no CORS (UI and API share an origin).

```mermaid
flowchart LR
  B[Browser<br/>file manager page] --> A[Cloudflare Access<br/>email policy]
  subgraph W[Worker: fileshare]
    S[Static assets<br/>public/: index.html, app.js, styles.css]
    API["/api routes<br/>list, file, folder, multipart, whoami"]
    C[scheduled cleanup<br/>hourly: deletes expired files]
  end
  A --> S
  A --> API
  T[Cron trigger<br/>0 * * * *] --> C
  API --> R[(R2 bucket: BUCKET<br/>files + expiresAt metadata, lifecycle rules)]
  C --> R
```

Every browser request passes Cloudflare Access first; the hourly cron runs inside the same Worker and deletes expired objects from the bucket.

| Part | Choice |
| --- | --- |
| Runtime | Cloudflare Workers, TypeScript, ES modules |
| Storage | One R2 bucket, binding `BUCKET` |
| UI | Static HTML + vanilla TypeScript/JS in `public/`, no framework, no build step beyond what Wrangler does |
| Router | Hand-written `switch` on method + path; no framework dependency |
| Tests | Vitest + `@cloudflare/vitest-pool-workers` |
| Deploy | Wrangler v4 |

**Project layout**

```
fileshare/
  wrangler.jsonc
  package.json
  tsconfig.json
  lifecycle.json          # R2 lifecycle safety-net rules
  src/
    index.ts              # fetch + scheduled entry points, router
    api/list.ts
    api/files.ts          # GET / HEAD / PUT / DELETE single object
    api/folders.ts        # mkdir, recursive delete
    api/multipart.ts      # create / part / complete / abort
    expiry.ts             # TTL parsing, isExpired(), cleanup()
    keys.ts               # path validation + normalisation
    http.ts               # json(), error() helpers
  public/
    index.html
    app.js
    styles.css
  test/
    *.test.ts
  DECISIONS.md
```

## 3. Configuration

`wrangler.jsonc` defines the bucket binding, the static assets, the hourly cron, and turns off the public `workers.dev` and preview URLs so Access cannot be bypassed.

```jsonc
{
  "$schema": "./node_modules/wrangler/config-schema.json",
  "name": "fileshare",
  "main": "src/index.ts",
  "compatibility_date": "2026-12-01",
  "workers_dev": false,
  "preview_urls": false,
  "routes": [{ "pattern": "files.example.com", "custom_domain": true }],
  "assets": { "directory": "./public" },
  "r2_buckets": [{ "binding": "BUCKET", "bucket_name": "fileshare" }],
  "triggers": { "crons": ["0 * * * *"] },
  "vars": { "MAX_TTL_HOURS": "720" }
}
```

- `files.example.com` is a placeholder; leave it as-is and list it in `DECISIONS.md` for the owner to change.
- Requests that match a file in `public/` are served as static assets; everything else (all `/api/*`) reaches the Worker.

**R2 lifecycle safety net** (`lifecycle.json`, applied once with `npx wrangler r2 bucket lifecycle set fileshare --file lifecycle.json`):

```json
{
  "rules": [
    {
      "id": "tmp-folder-30d",
      "enabled": true,
      "conditions": { "prefix": "tmp/" },
      "deleteObjectsTransition": { "condition": { "type": "Age", "maxAge": 2592000 } }
    },
    {
      "id": "abort-stale-multipart-1d",
      "enabled": true,
      "conditions": { "prefix": "" },
      "abortMultipartUploadsTransition": { "condition": { "type": "Age", "maxAge": 86400 } }
    }
  ]
}
```

Verify the JSON shape against `npx wrangler r2 bucket lifecycle set --help` and the Cloudflare lifecycle API docs before applying; adjust field names if Wrangler rejects it.

## 4. Data model

R2 is flat; folders are a naming convention. Every file is one object whose key is its full path, and every expiry lives in the object's own custom metadata, so there is no separate database.

**Keys**

- A file key is its path without a leading slash: `projects/2026/report.pdf`.
- A folder is any prefix ending in `/`. An empty folder is kept alive by a zero-byte marker object whose key ends in `/` (e.g. `projects/2026/`).
- `tmp/` is a reserved top-level folder covered by the 30-day lifecycle rule. The UI shows it with a label "Temporary (auto-deletes after 30 days)".

**Key validation** (`keys.ts`, applied to every incoming path; reject with 400 `invalid_path`):

- URL-decode once, then reject if empty, longer than 1,024 bytes (UTF-8), or containing `\`, a NUL or other control character.
- Reject any segment equal to `.` or `..`, and any empty segment (`a//b`).
- Strip one leading `/`. File keys must not end in `/`; folder keys must.

**Custom metadata on each object**

| Field | Type | Set when | Meaning |
| --- | --- | --- | --- |
| `expiresAt` | string, epoch ms | Upload with a TTL | File is expired once `Date.now() >= expiresAt` |
| `uploadedBy` | string | Every upload | Value of `Cf-Access-Authenticated-User-Email`, or `unknown` |
| `originalName` | string | Every upload | File name as chosen in the browser |

Standard HTTP metadata (`contentType`) is stored from the upload's `Content-Type` header, defaulting to `application/octet-stream`.

## 5. HTTP API

All routes live under `/api`, take and return JSON unless they move file bytes, and treat an expired file exactly like a missing one except for the status code (410).

| Method + path | Purpose | Success |
| --- | --- | --- |
| `GET /api/list?prefix=&cursor=` | List one folder level | 200 JSON |
| `GET /api/file/{key}` | Download (streams, supports Range) | 200 / 206 / 304 |
| `HEAD /api/file/{key}` | Same headers as GET, no body | 200 |
| `PUT /api/file/{key}?ttl=&overwrite=` | Single-request upload, body = raw bytes | 201 JSON |
| `DELETE /api/file/{key}` | Delete one file (idempotent) | 204 |
| `POST /api/folder/{key}/` | Create empty folder marker | 201 |
| `DELETE /api/folder/{key}/` | Delete folder and everything under it | 200 JSON |
| `GET /api/whoami` | Signed-in email | 200 JSON |
| `POST /api/mpu/...` | Multipart upload (section 7) | see section 7 |

`GET /api/whoami` returns `{ "email": string | null }`, read from the `Cf-Access-Authenticated-User-Email` header (used by the UI header, section 8).

**GET /api/list**

- `prefix` must be `""` or a valid folder key. Call `BUCKET.list({ prefix, delimiter: "/", cursor, include: ["customMetadata", "httpMetadata"] })`.
- Response: `{ prefix, folders: [{ key, name }], files: [{ key, name, size, uploaded, contentType, expiresAt, uploadedBy }], cursor }`. `expiresAt` is a number or `null`; `cursor` is `null` when not truncated.
- Omit the folder's own marker object and any file whose `expiresAt` has passed. Sort folders then files, by name, case-insensitive.

**GET / HEAD /api/file/{key}**

- Pass `range` and `onlyIf` from request headers to `BUCKET.get`. Return 206 with `Content-Range` for range requests, 304 when the ETag matches.
- Headers: `Content-Type`, `Content-Length`, `ETag` (use `httpEtag`), `Last-Modified`, `Accept-Ranges: bytes`, `Content-Disposition: attachment; filename*=UTF-8''<encoded name>` (or `inline` when `?inline=1`), `Cache-Control: private, no-store`.
- If expired: return 410 `expired` and delete the object via `ctx.waitUntil`.

**PUT /api/file/{key}**

- `ttl` = whole hours, 1 to `MAX_TTL_HOURS` (default 720); absent or `0` = never expires. Anything else → 400 `invalid_ttl`.
- If the key exists (and is not expired) and `overwrite` is not `1` → 409 `exists`.
- Stream `request.body` straight into `BUCKET.put`; never buffer it in memory. Store metadata as in section 4.
- Response: the same file object shape as in the list.

**DELETE /api/folder/{key}/**

- Refuse the root (`""`) with 400 `invalid_path`. List everything under the prefix (no delimiter), delete in batches of up to 1,000 keys, return `{ deleted: <count> }`.

**Errors** are always `{ "error": "<code>", "message": "<human text>" }`:

| Status | Code |
| --- | --- |
| 400 | `invalid_path`, `invalid_ttl`, `invalid_request` |
| 403 | `forbidden` (cross-site write, section 9) |
| 404 | `not_found` |
| 405 | `method_not_allowed` |
| 409 | `exists` |
| 410 | `expired` |
| 413 | `too_large` (single PUT over 100 MB; client should have used multipart) |
| 500 | `internal` (log the error with `console.error`; never leak stack traces) |

## 6. Auto-expiry

Expiry is enforced in three layers, so a file is unreachable the moment it expires, gone from storage within an hour, and anything in `tmp/` is gone within 30 days even if the cron fails.

| Layer | Where | Guarantees |
| --- | --- | --- |
| 1. Read-time check | `list`, `GET`, `HEAD`, `PUT` overwrite check | Expired files are hidden and return 410 immediately |
| 2. Hourly cleanup | `scheduled()` handler, cron `0 * * * *` | Expired objects are physically deleted within ~1 hour |
| 3. Lifecycle rule | R2 bucket config | `tmp/` objects deleted 30 days after upload; stale multipart uploads aborted after 1 day |

**`expiry.ts`**

```ts
export function parseTtl(raw: string | null, maxHours: number): number | null // hours, null = never; throws on invalid
export function expiresAtFrom(ttlHours: number | null, now = Date.now()): string | undefined
export function isExpired(meta: Record<string, string> | undefined, now = Date.now()): boolean
export async function cleanup(env: Env, now = Date.now()): Promise<{ scanned: number; deleted: number; done: boolean }>
```

**Cleanup algorithm**

1. Read the saved cursor from the object `.sys/cleanup-cursor` (absent = start from the beginning).
2. Loop: `BUCKET.list({ cursor, include: ["customMetadata"], limit: 1000 })`; collect keys where `isExpired` is true; `BUCKET.delete(keys)` in one call per page.
3. Stop after 20 list pages in one run (stays well inside Workers subrequest and CPU limits). If the listing is not finished, save the cursor to `.sys/cleanup-cursor`; if it is finished, delete that object.
4. Log one line: `cleanup scanned=<n> deleted=<n> done=<bool>`.

**Rules**

- `.sys/` is reserved: never shown in listings, and any user path starting with `.sys/` is rejected with 400 `invalid_path`.
- Overwriting a file replaces its metadata; a new upload without `ttl` clears the old expiry.
- Time comes only from `Date.now()`; tests inject `now`.

## 7. Large uploads (multipart)

Cloudflare rejects any single request body over 100 MB on Free and Pro plans, so the browser uploads files of 50 MB or more in 20 MiB parts through four multipart endpoints.

| Method + path | Body / query | Returns |
| --- | --- | --- |
| `POST /api/mpu/create` | JSON `{ key, ttl, overwrite, contentType, originalName }` | `{ key, uploadId }` |
| `PUT /api/mpu/part?key=&uploadId=&partNumber=` | raw bytes of one part | `{ partNumber, etag }` |
| `POST /api/mpu/complete` | JSON `{ key, uploadId, parts: [{ partNumber, etag }] }` | file object (as in list) |
| `POST /api/mpu/abort` | JSON `{ key, uploadId }` | 204 |

**Worker rules**

- `create` validates key, TTL and the overwrite/409 rule exactly like single PUT, then calls `BUCKET.createMultipartUpload(key, { httpMetadata, customMetadata })`. The expiry clock starts at `create`.
- `part` and `complete` use `BUCKET.resumeMultipartUpload(key, uploadId)`; `partNumber` must be 1 to 10,000.
- Errors from R2 (bad uploadId, wrong ETag) map to 400 `invalid_request`.

**Browser rules**

- Part size 20 MiB (all parts equal except the last; R2 needs at least 5 MiB). Max file size 5 GB.
- Up to 3 parts in flight at once; retry a failed part 3 times with 1 s, 2 s, 4 s back-off.
- On cancel or final failure, call `abort`. The 1-day lifecycle rule cleans up anything left behind.

## 8. Web UI

A single page at `/` that works on desktop and phone, with no framework and no external scripts or fonts.

**Layout**

- Header: app name, and the signed-in email if `/api/whoami` returns one.
- Breadcrumb of the current folder; each segment is a link. Current folder is kept in the URL hash (`#/projects/2026/`) so back/forward and reloads work.
- Toolbar: Upload button, "Expires" dropdown, New folder button.
- File list: folders first, then files. Columns: name, size (human units), uploaded (local time), expires (relative, e.g. "in 5 h", or "—"), actions (download, delete). On narrow screens collapse to name + size + a menu.
- A "Load more" button when the API returns a `cursor`.

**Expires dropdown**

| Label | `ttl` sent |
| --- | --- |
| Never | none |
| 1 hour | 1 |
| 1 day | 24 |
| 7 days | 168 |
| 30 days | 720 |

Default: Never. Inside `tmp/` show a note that files there are removed after 30 days regardless.

**Uploads**

- File picker (multiple) and drag-and-drop onto the list.
- Under 50 MB: single `PUT` via `XMLHttpRequest` for progress events. 50 MB and up: multipart (section 7).
- A progress panel with one row per file: name, percent, cancel. Refresh the listing when each upload finishes.
- On 409, ask "Replace existing file?" and retry with `overwrite=1` if confirmed.

**Other behaviour**

- Delete asks for confirmation; folder delete says how many items will go.
- Errors show the API's `message` in a dismissible banner.
- Respect `prefers-color-scheme` for light and dark.
- Every control is reachable by keyboard and has an accessible name.

## 9. Security and Access

The code contains no login logic: Cloudflare Access decides who reaches the Worker. The Worker's own job is to stop uploaded files from attacking the page and to refuse cross-site writes.

**Cloudflare Access (owner does this in the dashboard, not the agent)**

1. Workers & Pages → `fileshare` → enable Cloudflare Access for the Worker itself, so every hostname and preview URL is covered.
2. Policy: Allow, with the owner's chosen emails, email domain or identity-provider group.
3. Session duration: owner's choice (24 h suggested).

The agent writes these steps into `README.md` and does not attempt them.

**Worker-side protections (the agent builds these)**

- **Uploaded content can't run as the app.** Every file response sets `X-Content-Type-Options: nosniff` and `Content-Security-Policy: sandbox`. `?inline=1` is honoured only for `image/*` (except `image/svg+xml`), `video/*`, `audio/*`, `application/pdf` and `text/plain`; everything else is always `attachment`.
- **No cross-site writes.** For `PUT`, `POST` and `DELETE`, reject with 403 `forbidden` when the `Sec-Fetch-Site` header is present and is not `same-origin`.
- **UI headers.** `index.html` is served with `Content-Security-Policy: default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; frame-ancestors 'none'` and `Referrer-Policy: same-origin` (set these in `public/_headers`).
- **Path safety** as in section 4; `.sys/` reserved as in section 6.
- **No secrets** are needed; do not add any.

**Out of scope for v1:** validating the Access JWT inside the Worker. Leave a `TODO(access-jwt)` comment at the top of the router where it would go.

## 10. Build order, tests and acceptance

Build in five milestones; each ends with `npm test` and `npx tsc --noEmit` passing before the next starts.

**Milestones**

1. **Scaffold.** `npm create cloudflare@latest` (Worker, TypeScript), add `wrangler.jsonc` from section 3, `npx wrangler types`, Vitest pool-workers setup, `http.ts`, `keys.ts` with tests.
2. **Core API.** list, file GET/HEAD/PUT/DELETE, folder POST/DELETE, `whoami`, error format, security headers.
3. **Expiry.** `expiry.ts`, read-time checks wired into every route, `scheduled()` cleanup with saved cursor, `lifecycle.json`.
4. **Multipart.** four `/api/mpu/*` endpoints.
5. **UI + docs.** `public/` page per section 8, `_headers`, `README.md` with local dev, deploy and Access steps.

**Tests (Vitest, against local R2)**

- `keys`: accepts normal paths and Unicode names; rejects `..`, `//`, `\`, control characters, `.sys/` paths, over-long keys.
- `expiry`: `parseTtl` bounds (0, 1, 720, 721, -1, "abc", "1.5"); `isExpired` exactly at and around the boundary with injected `now`.
- API: upload → list → download round-trip; 409 without `overwrite`; Range returns 206 with correct bytes; folder delete removes 1,500 nested objects across two batches.
- Expiry end-to-end: upload with `ttl=1`, advance `now` by 1 h → list hides it, GET returns 410; run `cleanup` → object gone; file without TTL untouched.
- Cleanup resumes: with a page budget of 1 and 3 pages of objects, three runs delete all expired files and the cursor object is removed at the end.
- Multipart: create → 3 parts → complete gives a file whose size and bytes match; abort leaves nothing listed.
- Security: cross-site `Sec-Fetch-Site` on DELETE → 403; an uploaded `.html` downloaded with `?inline=1` is still `attachment` and carries `Content-Security-Policy: sandbox`.

**Acceptance checklist**

- [ ] `npx wrangler dev` serves the UI at `http://localhost:8787` and every feature works against local R2.
- [ ] A 1 GB file uploads through the UI with progress and downloads with an identical SHA-256.
- [ ] A file uploaded with "1 hour" disappears from the list after an hour and is deleted by the next cron run (check with `npx wrangler dev --test-scheduled` and `curl "http://localhost:8787/__scheduled"`).
- [ ] `npm test` and `npx tsc --noEmit` pass; no runtime dependencies beyond Wrangler's own.
- [ ] `README.md` covers: install, local dev, `wrangler r2 bucket create fileshare`, applying `lifecycle.json`, deploy, and the Access steps in section 9.

**Deploy (owner runs)**

```bash
npx wrangler r2 bucket create fileshare
npx wrangler r2 bucket lifecycle set fileshare --file lifecycle.json
npx wrangler deploy
# then enable Cloudflare Access on the Worker in the dashboard
```
