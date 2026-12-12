# Decisions

Choices made where SPEC.md was silent or out of date, newest milestone last.

## Owner action required

- **Custom domain.** `wrangler.jsonc` is not committed, so the real hostname stays out of the repo. Copy `wrangler.example.jsonc` to `wrangler.jsonc` and replace the placeholder `files.example.com` with your hostname. Tests read the template, so they run on a fresh clone. Enable Cloudflare Access on the Worker before deploying with a public route.

## Milestone 1 — Scaffold

- **Repo root is the project root.** The spec's `fileshare/` folder is this repository itself; `npm create cloudflare` was run in a scratch directory and its output copied in, because C3 refuses a non-empty directory.
- **C3 options.** `--type=hello-world --lang=ts --no-git --no-deploy --no-agents`. The generated `wrangler.jsonc` (observability, source-map upload) was replaced with the spec's config verbatim.
- **Test package renamed.** `@cloudflare/vitest-pool-workers` is deprecated ("renamed to `@cloudflare/vitest-plugin`"). We use `@cloudflare/vitest-plugin` 1.x with Vitest 5, as C3 now generates. It is configured as a Vite plugin (`cloudflareTest()` in `vitest.config.mts`) that reads `wrangler.jsonc`.
- **`npm test` runs once.** `test` is `vitest run`, so it exits for the milestone gate; `test:watch` keeps watch mode.
- **Type-checking tests.** The root `tsconfig.json` (what `npx tsc --noEmit` checks) excludes `test/`, as C3 generates it. `npm run typecheck` checks both `src/` and `test/`.
- **Placeholder `public/index.html`.** Wrangler refuses to start if the `assets.directory` does not exist, so a stub page stood in until milestone 5 replaced it.
- **Static assets in tests.** `SELF.fetch` in the Vitest pool reaches the Worker directly, not the assets layer, so asset serving is checked with `wrangler dev`, not unit tests.
- **Error helpers.** Each error code maps to exactly one status (SPEC section 5), so `error(code, message)` derives the status. Handlers throw `HttpError`; the router converts it. Unknown errors are logged with `console.error` and returned as a generic 500 `internal`.

### Key validation (`src/keys.ts`)

- **Decode once, only for URL paths.** `decodePath()` is applied to keys taken from the request path (`/api/file/{key}`). Keys from query strings (`?prefix=`, `?key=`) and JSON bodies are already decoded by `URLSearchParams`/`JSON.parse` and are not decoded again, so a file named `100%.txt` works everywhere. Malformed percent-encoding is `invalid_path`.
- **Check order.** Strip one leading `/`, then check: non-empty, well-formed Unicode, ≤ 1,024 UTF-8 bytes, no `\`, no control characters, trailing-slash rule, no empty / `.` / `..` segments, not under `.sys/`.
- **"Control character"** means Unicode category Cc: U+0000–U+001F and U+007F–U+009F.
- **Ill-formed Unicode** (lone surrogates, possible from JSON bodies) is rejected as `invalid_path`; R2 keys must be valid UTF-8.
- **`.sys` reservation** follows the spec literally: anything starting with `.sys/` is rejected. A file named exactly `.sys` at the root is allowed (it is a different key and is not hidden).
- **Root.** `validatePrefix("")` accepts the root for listing; `validateFolderKey("")` rejects it, which gives folder create/delete their 400 on the root.
- **Test isolation.** Unlike the old pool, `@cloudflare/vitest-plugin` keeps R2 data between tests. `test/setup.ts` empties the bucket after each test. (`reset()` from `cloudflare:test` also works but floods stderr with Durable Object teardown logs.)

## Milestone 2 — Core API

- **Router.** `matchRoute()` maps the path to one of `list | whoami | file | folder`; a `switch` on `"<METHOD> <route>"` dispatches. A known route with the wrong method is 405 with an `Allow` header; an unknown path is 404 `not_found`.
- **Cross-site check comes first**, before routing, for every `PUT`/`POST`/`DELETE`. Following the spec literally, any `Sec-Fetch-Site` value other than `same-origin` (including `same-site` and `none`) is refused. Requests without the header (curl, scripts) are allowed.
- **TTL is milestone 3.** In this milestone `PUT` ignores `?ttl=`; files never expire yet.
- **Names.** `name` in listings and the `Content-Disposition` filename are the key's last segment. A single `PUT` has no other source for the browser's file name, so `originalName` is also stored as the key's last segment.
- **`uploaded`** is an ISO 8601 string.
- **`uploadedBy`** reads `unknown` for objects that have no such metadata (e.g. written outside the API).
- **Sorting** uses `Intl.Collator('en', { sensitivity: 'base' })` with a case-sensitive tie-break. Sorting is per page: with more than one page (over ~1,000 entries) each page is sorted on its own.
- **PUT needs `Content-Length`.** R2 rejects bodies of unknown length, so a chunked `PUT` with no `Content-Length` is 400 `invalid_request`. The 413 limit is 100 MiB (104,857,600 bytes).
- **Overwrite check is head-then-put.** Two simultaneous uploads to the same new key can both succeed (the last one wins). That is acceptable for a private share.
- **Ranges.** `range` and `onlyIf` are passed to R2 as request headers, per the spec. R2 serves one satisfiable range and otherwise returns the whole object, so the response is 206 only when R2 returned part of the object. A range that covers the whole file (`bytes=0-`) gets 200. Local R2 does not reject unsatisfiable ranges; if production R2 throws a range error, the Worker answers 416 (this path is not covered by tests).
- **Failed preconditions.** 304 for `If-None-Match` / `If-Modified-Since`. 412 (empty body) if the request carried `If-Match` or `If-Unmodified-Since`, since a 304 would be wrong there. 412 and 416 are outside the spec's error table and have no JSON body.
- **HEAD** uses `BUCKET.head()` and ignores `Range` and conditional headers; it always answers 200 or 404.
- **Inline allow-list** compares the media type without parameters, case-insensitively (`Text/Plain; charset=utf-8` counts as `text/plain`).
- **Folder create is idempotent**: 201 with `{ key, name }` even if the folder exists or has contents.
- **Folder delete count** includes folder marker objects (`{ deleted }` is the number of R2 objects removed).

## Milestone 3 — Expiry

- **`lifecycle.json` is the spec's JSON, unchanged.** Checked against Wrangler 4.170: `lifecycle set --file` passes `rules` straight to the API. Its own `lifecycle add` builds the same field names (`deleteObjectsTransition` / `abortMultipartUploadsTransition`, `condition: { type: "Age", maxAge: <seconds> }`). Not applied: that needs the owner's account.
- **Injected clock.** `src/index.ts` exports `handle(request, env, exec, now = Date.now())`; `fetch` calls it. Handlers receive an `ApiContext` holding `now`, read once per request. Tests call `handle()` with a chosen `now`; `cleanup(env, now)` works the same way.
- **`ttl` parsing.** Digits only, so `+1`, `1e2`, ` 1` and `0x10` are `invalid_ttl`. Absent, empty (`?ttl=`) and `0` all mean "never". `MAX_TTL_HOURS` falls back to 720 if it is missing or not a positive integer.
- **Malformed `expiresAt`** metadata (not a number) is treated as "never expires", so a bad value can't make a file vanish.
- **Expired files on GET and HEAD** answer 410 and are deleted via `waitUntil`. HEAD does this too, so it matches GET. The 410 check runs before Range/conditional handling, so an expired file never answers 206/304/412.
- **Cleanup options.** `cleanup(env, now, { maxPages = 20, pageSize = 1000 })`: the optional third argument lets tests use small pages. The cron always uses the defaults.
- **Stale cleanup cursor.** If R2 rejects the saved cursor, cleanup logs it and restarts from the beginning within the same run, instead of failing every hour.
- **Cursor object.** It is written only when a run stops early, and deleted only when a run finishes after having started from a saved cursor. It has no `expiresAt`, so cleanup never deletes it as expired.
- **Background-delete race.** Between a GET seeing an expired file and its `waitUntil` delete, a new upload to the same key could be deleted. The window is a few milliseconds and R2 has no conditional delete; accepted.

## Milestone 4 — Multipart

- **Status codes.** `create` → 201 `{ key, uploadId }`, `part` → 200 `{ partNumber, etag }`, `complete` → 201 with the file object (same as a single `PUT`), `abort` → 204.
- **Request fields.** `key` in JSON or the query string is already decoded and goes straight to `validateFileKey`. A missing or non-string `key` is `invalid_request`; a malformed one is `invalid_path`. `ttl` may be a number or a string (`24` or `"24"`), and `null`, `0` and `""` mean never; it then goes through the same `parseTtl` as `PUT`. `overwrite` accepts `true`, `1` or `"1"`.
- **`contentType` / `originalName`.** Optional. `contentType` must be printable ASCII, at most 255 characters, otherwise `invalid_request` (a bad value could otherwise break the stored header). `originalName` defaults to the key's last segment; it must be at most 1,024 bytes with no control characters.
- **Part bodies** follow the single-`PUT` rules: `Content-Length` is required and over 100 MiB is 413. The part streams straight to R2.
- **`partNumber`** must be a whole number from 1 to 10,000, as digits in the query string or a JSON number in `complete`. `complete` sorts parts by number, since R2 needs ascending order and parallel uploads finish out of order, and rejects a repeated part number.
- **R2 errors** from `uploadPart`/`complete`/`abort` (unknown `uploadId`, wrong ETag, a non-final part under 5 MiB) become 400 `invalid_request`. The message includes R2's text, which is useful when debugging the UI and contains no stack trace.
- **409 is checked only at `create`**, as the spec says. A file written to the same key while a multipart upload is in flight is replaced when it completes.

## Milestone 5 — UI and docs

- **`lib.js` + `app.js`.** Everything that doesn't touch the DOM (formatting, hash routing, the single-PUT/multipart uploader with its retries and abort, folder counting) is in `public/lib.js`, behind a small `send()` transport. The browser's `send()` uses `XMLHttpRequest` for upload progress. `test/ui-lib.test.ts` runs the same code against the real Worker with a `fetch`-based `send()`. `public/app.js` handles only the DOM.
- **Type-checked JS.** `public/*.js` is plain JavaScript (no build step) with `// @ts-check` and JSDoc. `tsconfig.ui.json` checks it with the DOM types, and `npm run typecheck` includes it.
- **Size units** are 1,024-based and labelled KB / MB / GB. Thresholds: single PUT below 50 MiB, 20 MiB parts, 5 GiB maximum file size (checked before anything is sent).
- **Retries.** A part is retried (1 s, 2 s, 4 s) after a network error, 408, 429 or 5xx; other 4xx answers fail at once, since retrying won't help. A retried part restarts from zero. A whole single-PUT upload is not retried.
- **One file at a time.** Files from one pick or drop upload in sequence; each multipart file already has 3 parts in flight.
- **Upload panel.** Finished rows disappear after 3 s; failed rows stay with the error (also shown in the banner) until dismissed. The listing refreshes after each upload if you're still in that folder; this resets "Load more" to the first page.
- **Overwrite prompt.** On 409, a native `confirm()` asks `"<name>" already exists. Replace existing file?` and retries with `overwrite`. New folder and delete use native `prompt()` / `confirm()` too, which are keyboard accessible and need no extra markup.
- **Folder delete count.** There is no count endpoint, so the page walks the listing API (BFS, following cursors) and counts files plus subfolders, stopping at 5,000 ("More than 5,000 items"). Expired files are not counted but are deleted.
- **`tmp/` is always shown at the root**, with its "Temporary (auto-deletes after 30 days)" label, even before it exists. That virtual row has no Delete action. Inside `tmp/` a note says files are removed after 30 days whatever the Expires setting.
- **Downloads.** The file name and the Download action both link to `/api/file/{key}` with `download`; the Worker's `attachment` disposition does the rest. No inline previews (out of scope).
- **Narrow screens** (≤ 640 px) show name, size and a ⋯ menu (`<details>`), as the spec asks. Uploaded/Expires columns and inline actions are hidden. One menu is open at a time; Escape or clicking elsewhere closes it.
- **Drag and drop** accepts files only. A dropped folder is skipped with a message. Drops outside the list are swallowed so the browser doesn't navigate away from the page.
- **`_headers`** applies the CSP and `Referrer-Policy` to `/*`, i.e. all static assets, a superset of "index.html". The page uses no inline scripts or styles (`style-src 'self'`). The favicon is a `data:` URL so browsers don't request `/favicon.ico` and get a 404.
- **Deploy order.** README suggests a first deploy without `routes` so Access can be enabled before the hostname goes live.
