# Make this project deployable with App Deployer

> **For the Claude session reading this:** this file was dropped into a project so you can convert the project to
> deploy with **App Deployer**, a personal deployment dashboard. Read all of it, then look through the project, then
> make the changes in "What to do". Keep the project working the way it does today for local development. Don't add
> features, don't change what the app does, and never put a secret in the repo, its image or GitHub (no GitHub
> secrets, no committed `.env`). When you're done, report back with the checklist at the end. You can delete this
> file from the project afterwards; it's a guide, not part of the app.

> **A static site doesn't need any of this.** If the project is only HTML, CSS and JavaScript (or a built
> single-page app: a Vite or React `dist` folder) with no server code of its own, don't convert it: zip the site (or
> the build's output folder) and upload it on the dashboard's **Sites** page, which serves it straight from the
> server's disk under its own address. Tell the owner that instead of making the changes below.

## How App Deployer runs an app

App Deployer runs each app as one or more **Docker containers** on the owner's servers, from images in the GitHub
Container Registry (`ghcr.io`). It reads the repo's **`deployer.json`** to know how. Per deploy it:

1. **Pulls the image** `ghcr.io/<owner>/<name>:<version>`. Images are built by GitHub Actions when a version tag
   `vX.Y.Z` is pushed (the dashboard's Releases page makes the tag).
2. **Writes the container's environment** from the deployment's settings, which the owner keeps in the dashboard. The
   dashboard encrypts them; they never live in GitHub. On top of those settings it sets:
   - `PORT`: the port to listen on. **Listen on `process.env.PORT` (or your language's equivalent)**, never a fixed
     port. On a home server containers share the host's network and get a free port (3100–3199), not the one in
     `deployer.json`.
   - `DATABASE_URL`, for a component with `"database": true`: `postgres://user:password@host:port/db`. The database
     is on the server's own Postgres (a database and login of its own per deployment), which doesn't use SSL, so
     **don't force SSL**: turn it on only if the URL has `?sslmode=require`.
3. **Runs the migrate command**, if there is one, from the new image in a one-off container with the same environment.
   This happens before the new version starts, while the old one keeps serving. If it fails, the deploy stops and the
   old version stays up. Rollbacks don't run it.
4. **Starts the container** and waits for the **health path** to answer `200`. If it answers JSON with a `"version"`,
   that version must match the one deployed.
5. **Routes the hostname** (`<name>.fellaguy.in` and the like) to it through Caddy and a Cloudflare Tunnel. HTTPS ends
   at Cloudflare: the app gets plain HTTP with `X-Forwarded-Proto: https` and `X-Forwarded-For`.

Files written at runtime are lost on the next deploy unless their folder is a **volume** in `deployer.json`. A volume
is kept on the server, owned by uid 1000.

## What to do

### 1. Find the components

A **component** is one container. Most apps are one **service** (it answers HTTP). Split only what already runs
separately:
- a background **worker** (no port, no hostname);
- a separately deployed frontend and backend. Often they're better served as one container, with the backend serving
  the built frontend.

Each component needs its own image. A static site (HTML/JS/CSS only) is a service too: serve it with a small web
server in the image, as in step 4.

### 2. Configuration from the environment, at runtime

- **Server code:** read every setting, secret or address from environment variables. Keep `.env` files working for
  local development (dotenv is fine), but the deployed app gets real environment variables, not a file.
- **Browser code:** values that end up in the browser (an API key restricted by referrer, a Firebase web config, a
  public API URL) must not be baked in at build time. Bake them in and the image only works for one deployment, and
  the values sit in the repo or CI. Instead:
  1. The server (or the static site's web server, at container start) answers `/env.js` with
     `window.__ENV = {...}`, built from environment variables, and `Cache-Control: no-store`.
  2. `index.html` loads `<script src="/env.js"></script>` before the app's own script.
  3. The code reads `window.__ENV?.NAME`, falling back to the dev value (such as `import.meta.env.VITE_NAME`).
  4. A dev copy of `public/env.js` sets `window.__ENV = window.__ENV || {}`.

  **Only ever put values in `/env.js` that are fine for anyone to see.**
- **The public address** (for links in emails, CORS, OAuth redirects): take it from a setting such as `APP_URL`.
  Declare it in `deployer.json` with `"value": "{{url}}"`; the dashboard fills `{{url}}` with `https://<hostname>`.
  Don't hardcode a domain.
- **Behind a proxy:** trust `X-Forwarded-*` from the proxy (Express: `app.set('trust proxy', 1)`). Do this for secure
  cookies, redirects and client IPs. Don't redirect HTTP to HTTPS yourself; Cloudflare already does.

### 3. Database (only if the app uses one)

- **Connection:** use `DATABASE_URL` when it's set; keep the old separate settings working for development if there
  are any. Turn on SSL only when the URL says `sslmode=require` (or a setting says so).
- **Migrations:** make them one command that can run on every deploy and only applies what's new (Sequelize, Prisma,
  Knex, Drizzle, Alembic, Flyway and the like). Put it in `"migrate"`.
- **Seed data:** put it in the same command, and it must only run once:
  - Sequelize: `seederStorage: 'sequelize'`, so seeders are recorded like migrations.
  - Otherwise: idempotent `INSERT … ON CONFLICT DO NOTHING`.

  A new seed is a new file; editing a seed that already ran does nothing.
- **First admin user:** never seed a known password. Take it from a setting (for example `ADMIN_INITIAL_PASSWORD`)
  declared with `"generate": true`. Development can keep its current default.
- **Rolling releases:** migrations run while the old version still serves, so don't drop or rename a column the
  running version uses in the same release.

### 4. Dockerfile (and `.dockerignore`)

- **Build:** a multi-stage build. Build with dev dependencies, then copy only what runs into a slim final stage.
- **User:** run as a **non-root user with uid 1000** (`USER node` in the official Node images), so volumes are
  writable.
- **Port:** `ENV PORT=8080` as the default, `EXPOSE` it, and listen on `$PORT`.
- **Version:** take the version as a build argument and expose it to the health check:
  ```dockerfile
  ARG VERSION=dev
  ENV APP_VERSION=$VERSION
  ```
- **Health:** a health path that answers once the app can serve, e.g. `GET /healthz` → `200 {"status":"ok","version":"<APP_VERSION>"}`.
  Put it under the API prefix if the app has one (`/api/health`). Don't make it depend on outside services; checking
  the database is fine.
- **Install:** `npm ci` (or the lockfile equivalent). The lockfile must match `package.json`, and tools the migrate
  command uses must be in production dependencies.
- **Headless Chrome (Puppeteer and the like):** install Debian's `chromium` in the image, set
  `PUPPETEER_SKIP_DOWNLOAD=true` and `PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium`, and launch with `--no-sandbox`.
- **A static site:** build it, then serve it with Caddy (`caddy:2-alpine`) or an unprivileged nginx on `$PORT`:
  - Caddy and nginx both read env vars in their config, or generate `/env.js` in an entrypoint script.
  - Add `try_files` to `index.html` for a single-page app.
  - Long caching for hashed assets, `no-cache` for `index.html`.
  - A `/healthz` that answers the version (Caddy: `respond /healthz "{\"version\":\"{$APP_VERSION}\"}" 200`).
- **`.dockerignore`:** leave out `node_modules`, `.git`, `.env*`, local uploads and build output.

### 5. The image workflow

Copy this to `.github/workflows/image.yml` as it is. A `v1.2.3` tag builds and publishes
`ghcr.io/<owner>/<repo>:1.2.3`, with `<owner>/<repo>` lowercased. It uses only the built-in `GITHUB_TOKEN`; add no
secrets.

```yaml
# Builds and publishes the image when a version tag (v1.2.3) is pushed, for App Deployer to deploy:
# ghcr.io/<owner>/<repo>:1.2.3. App Deployer's Releases page makes the tag; pushing one by hand works too.
name: image

on:
  push:
    tags: ['v*.*.*']

permissions:
  contents: read
  packages: write

jobs:
  image:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - name: Version and image name
        id: v
        run: |
          echo "version=${GITHUB_REF_NAME#v}" >> "$GITHUB_OUTPUT"
          echo "image=ghcr.io/${GITHUB_REPOSITORY,,}" >> "$GITHUB_OUTPUT"
      - uses: docker/setup-buildx-action@v3
      - uses: docker/login-action@v3
        with:
          registry: ghcr.io
          username: ${{ github.actor }}
          password: ${{ secrets.GITHUB_TOKEN }}
      - uses: docker/build-push-action@v6
        with:
          context: .
          push: true
          build-args: VERSION=${{ steps.v.outputs.version }}
          tags: ${{ steps.v.outputs.image }}:${{ steps.v.outputs.version }}
          cache-from: type=gha
          cache-to: type=gha,mode=max
```

**More than one component:** add one build step per image, with its own `file:` (Dockerfile) and a tag such as
`${{ steps.v.outputs.image }}-worker:<version>`. Then set each component's `"image"` in `deployer.json` to match.

**First tag:** if the first `v…` tag is pushed in the same push as a new workflow file, GitHub sometimes doesn't start
the run. Push the workflow first; or, if no run appears, delete the tag on GitHub and push it again.

### 6. `deployer.json`

Put it at the root of the default branch. The dashboard reads it from GitHub (Settings → Apps lists the owner's
repos, and ticking one makes it deployable). After you change it, the owner clicks **Update from GitHub**.

```jsonc
{
  "name": "Shop",                       // shown on the dashboard (default: the repo's name)
  "key": "shop",                        // short, lowercase, 2–21 chars; in database names (default: from the repo name)
  "description": "Online shop: Express API serving the Vue client, Postgres.",
  "components": [
    {
      "key": "shop",                    // unique across all apps (default: the app's key)
      "name": "Shop",
      "kind": "service",                // "service" (HTTP, gets a hostname) or "worker" (no port)
      "image": "ghcr.io/owner/shop",    // default: ghcr.io/<owner>/<repo>, lowercase, no tag
      "port": 8080,                     // what it listens on by default; it must still read PORT
      "health": "/api/health",          // 200 when ready; JSON {"version"} is checked
      "prefix": "web",                  // hostnames: <main name>.<zone>, other services <main name>-<prefix>.<zone>
      "required": true,                 // part of every deployment (default true)
      "database": true,                 // gets DATABASE_URL (a database of its own per deployment)
      "migrate": ["npm", "run", "db:deploy"],  // run before each deploy; needs "database": true
      "volumes": ["/app/server/uploads"]       // folders kept across deploys (absolute paths in the container)
    }
  ],
  "settings": [
    {"key": "JWT_SECRET", "generate": true, "description": "Signs login tokens"},
    {"key": "ADMIN_INITIAL_PASSWORD", "generate": true, "description": "The first admin's password (shown in the dashboard)"},
    {"key": "APP_URL", "value": "{{url}}", "description": "Public address, for links in emails"},
    {"key": "SMTP_HOST", "required": false, "description": "Mail server; mail is off without it"},
    {"key": "MAPS_API_KEY", "description": "Google Maps browser key, restricted to the site's address"}
  ]
}
```

Write real JSON: no comments. The `//` notes above only explain the fields.

**`settings`** lists every environment variable the app reads, so the owner sees them in the deploy form:
- `"generate": true`: the dashboard makes a random 64-character secret for a new deployment. Use it for signing keys,
  session secrets and first passwords.
- `"value"`: a default. `{{url}}` is the deployment's `https://` address; `{{url:<component key>}}` is another
  component's address; `{{internal:<component key>}}` is a service's internal address, for one component calling
  another on the server.
- No value, not generated: the owner must fill it in before deploying, unless `"required": false`.
- Leave out `PORT`, `DATABASE_URL` and anything starting with `DB2_`; the dashboard sets those.

Plain constants that don't vary between deployments (`NODE_ENV=production`, tool paths) belong in the Dockerfile's
`ENV`, not here.

### 7. Check it

- **Build:** `docker build --build-arg VERSION=0.0.0-test -t app-test .` and run it with `-e PORT=8123` plus the
  settings (and `DATABASE_URL` against a scratch database). Then check:
  - the site works on that port;
  - the health path returns the version;
  - `/env.js` has the browser values;
  - a deep link works (single-page apps);
  - the migrate command runs twice without failing (`docker run --rm --entrypoint npm app-test run db:deploy`, or the
    equivalent).
- **No Docker:** run the server the way the image would (production env, `PORT`, the built frontend) and check the
  same things.
- **Development:** confirm the usual dev command still works.
- **Validate:** check `deployer.json` against the rules above.

### 8. Commit, then tell the owner

Commit the changes. Don't push a version tag unless asked: the owner releases from the dashboard. Then report:

- **Components:** what they are (images, ports, health paths, volumes, database, migrate command).
- **Settings:** every one in `deployer.json`, and which ones the owner must fill in at the first deploy (with where to
  get each, e.g. "SMTP credentials from your mail provider").
- **Outside the repo:** anything the owner must do elsewhere. For example:
  - add the new hostname to an API key's allowed referrers;
  - add it to Firebase/OAuth authorized domains;
  - move data from an old server.
- **Not done:** anything you weren't able to check.

The owner then:
1. Pushes, and makes the first release (a `v1.0.0` tag) on the Releases page.
2. Ticks the repo in **Settings → Apps**.
3. Deploys it from the **Apps** page.
