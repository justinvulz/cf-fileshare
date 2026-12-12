# FileShare

A private, browser-based file share on Cloudflare. One Worker serves the web page and a JSON API and stores files in one R2 bucket. Files can be given a time-to-live (1 hour to 30 days) and are deleted automatically when it runs out. Cloudflare Access sits in front and decides who can sign in; the code has no login of its own.

- Browse folders, upload (button or drag and drop), download, delete, create folders.
- Uploads up to 5 GB: files under 50 MB go up in one request, larger ones in 20 MiB parts, 3 at a time, with retries.
- Expired files disappear at once and are physically deleted within the hour; anything in `tmp/` is deleted 30 days after upload regardless.

The full design is in [SPEC.md](SPEC.md); choices made where the spec was silent are in [DECISIONS.md](DECISIONS.md).

## Install

Requires Node.js 22 or newer. On Nix, `nix develop` (or direnv with the included `.envrc`) gives you the right Node.

```bash
npm ci
cp wrangler.example.jsonc wrangler.jsonc   # local config; gitignored
```

There are no runtime dependencies; everything in `package.json` is development tooling (Wrangler, TypeScript, Vitest).

## Local development

```bash
npm run dev          # same as: npx wrangler dev
```

Open <http://localhost:8787>. Files go to a local R2 simulation under `.wrangler/state/`, so nothing touches your Cloudflare account. Cloudflare Access is not in front of the local server, so the header shows no email and uploads are recorded as `unknown`.

To trigger the hourly cleanup by hand:

```bash
npx wrangler dev --test-scheduled
curl "http://localhost:8787/__scheduled"     # in another terminal; logs "cleanup scanned=… deleted=… done=…"
```

### Tests and type checks

```bash
npm test             # Vitest, running inside the Workers runtime against local R2
npm run typecheck    # Worker (src/), tests (test/) and browser code (public/)
```

`npx tsc --noEmit` checks the Worker alone.

## Deploy

You need a Cloudflare account with R2 enabled and a domain (zone) on Cloudflare for the hostname you want to use.

1. **Sign in:** `npx wrangler login`
2. **Pick the hostname:** `cp wrangler.example.jsonc wrangler.jsonc`, then in `wrangler.jsonc` replace the placeholder `files.example.com` in `routes` with your own hostname, e.g. `files.yourdomain.com`. Wrangler creates the DNS record for it on deploy. `wrangler.jsonc` is gitignored so your hostname stays out of the repo.
3. **Create the bucket:**
   ```bash
   npx wrangler r2 bucket create fileshare
   ```
4. **Apply the lifecycle rules** (deletes `tmp/` objects after 30 days and abandoned multipart uploads after 1 day):
   ```bash
   npx wrangler r2 bucket lifecycle set fileshare --file lifecycle.json
   ```
5. **Deploy:**
   ```bash
   npx wrangler deploy
   ```
6. **Turn on Cloudflare Access** right away (next section). Until you do, anyone who knows the hostname can use the file share.

**To avoid that gap**, do the first deploy without a public hostname: remove the `routes` entry, run `npx wrangler deploy` (Wrangler warns that there are no deploy targets; that's expected), enable Access as below, then put `routes` back and deploy again. `workers_dev` and `preview_urls` are off, so a Worker without routes can't be reached.

## Cloudflare Access (do this in the dashboard)

The Worker trusts Cloudflare Access to decide who reaches it.

1. Go to **Workers & Pages → fileshare** and enable **Cloudflare Access** for the Worker itself, so every hostname and preview URL is covered.
2. Set the policy to **Allow**, with the email addresses, email domain or identity-provider group that should have access.
3. Choose a **session duration**; 24 hours is a good default.

Then open your hostname: you should see the Access sign-in, and after signing in, your email in the page header.

The Worker does not yet verify the Access JWT itself (see `TODO(access-jwt)` in `src/index.ts`). It relies on `workers_dev: false` and `preview_urls: false`, so the only way in is through Access.

## How it works

| Part | Where |
| --- | --- |
| Web page (no framework, no build step) | `public/index.html`, `public/app.js` (DOM), `public/lib.js` (formatting and upload logic), `public/styles.css`, `public/_headers` (CSP) |
| Router, `fetch` and `scheduled` handlers | `src/index.ts` |
| Listing, files, folders, multipart | `src/api/*.ts` |
| Expiry and cleanup | `src/expiry.ts` |
| Path validation | `src/keys.ts` |

**API** (all under `/api`, JSON in and out except file bytes; errors are `{ "error": code, "message": text }`):

| Method + path | Purpose |
| --- | --- |
| `GET /api/list?prefix=&cursor=` | One folder level: `{ prefix, folders, files, cursor }` |
| `GET` / `HEAD /api/file/{key}` | Download; supports `Range` and `If-None-Match`; `?inline=1` for safe types |
| `PUT /api/file/{key}?ttl=&overwrite=1` | Upload up to 100 MB in one request; `ttl` in hours (1–720) |
| `DELETE /api/file/{key}` | Delete a file |
| `POST` / `DELETE /api/folder/{key}/` | Create an empty folder / delete a folder and everything in it |
| `POST /api/mpu/create`, `PUT /api/mpu/part`, `POST /api/mpu/complete`, `POST /api/mpu/abort` | Multipart upload for large files |
| `GET /api/whoami` | `{ email }` of the signed-in user |

**Expiry** works in three layers: expired files are hidden and return 410 as soon as they expire, the hourly cron (`0 * * * *`) deletes them from R2, and the R2 lifecycle rule removes anything under `tmp/` after 30 days even if the cron never runs.

**Safety:** downloaded files are always sent with `Content-Security-Policy: sandbox` and `X-Content-Type-Options: nosniff`, and only images (not SVG), audio, video, PDF and plain text may open in the browser; everything else downloads. Writes (`PUT`, `POST`, `DELETE`) from other sites are refused. No secrets are needed.
