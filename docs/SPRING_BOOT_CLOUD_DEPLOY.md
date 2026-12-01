# Deploying CampusLoop Spring Boot Backend Directly

This guide deploys `CampusLoop-Backend` as the **real Spring Boot JVM service** (PostgreSQL + Redis + S3/R2 + STOMP WebSocket `/ws`) instead of reimplementing endpoints inside the Cloudflare Worker (`cloudflare-edge/`).

Running the real Spring Boot codebase guarantees 100% parity with `api-docs-campusloop.json` — including the 5 endpoints that were missing from the older spec/worker:
- `POST /api/v1/stories/{storyId}/view`
- `POST /api/v1/channels/{channelId}/read`
- `GET /api/v1/stories/feed`
- `GET /api/v1/posts/feed`
- `GET /api/v1/channels/my-channels`

---

## 1. Set Up Cloudflare R2 (Publicly Reachable Media URLs for Phones)

Physical phones cannot reach `localhost:9000` (local MinIO). Use **Cloudflare R2** (S3-compatible) so `StorageServiceImpl` generates publicly reachable `https://` presigned `PUT`/`GET` URLs:

1. In **Cloudflare Dashboard -> R2 Object Storage**:
   - Create a bucket named `campusloop`.
   - Go to **Manage R2 API Tokens -> Create API Token** with **Object Read & Write** permissions on `campusloop`.
   - Copy:
     - **S3 Endpoint**: `https://<CLOUDFLARE_ACCOUNT_ID>.r2.cloudflarestorage.com`
     - **Access Key ID** (`S3_ACCESS_KEY`)
     - **Secret Access Key** (`S3_SECRET_KEY`)
2. Open the `campusloop` bucket -> **Settings -> CORS Policy** and add:
   ```json
   [
     {
       "AllowedOrigins": ["*"],
       "AllowedMethods": ["GET", "PUT", "HEAD"],
       "AllowedHeaders": ["*"],
       "ExposeHeaders": ["ETag"],
       "MaxAgeSeconds": 3600
     }
   ]
   ```

---

## 2. Deploy to a Cloud PaaS from GitHub

Push your latest branch (with `Dockerfile`, `src/main/resources/application.yml`, `railway.json`, `render.yaml`) to GitHub.

### Option A: Railway (Recommended — 1-click Postgres + Redis + Dockerfile)

1. Create a new Railway Project -> **Deploy from GitHub repo** (`2labor/CampusLoop-Backend-`).
   - Railway auto-detects `railway.json` and builds `Dockerfile` with healthcheck `/api/v1/health`.
2. Add **PostgreSQL** and **Redis** services in the same Railway project.
3. Set these **Service Variables** on the Spring Boot service:

| Variable | Value |
| :--- | :--- |
| `PORT` | `8080` |
| `SPRING_DATASOURCE_URL` | `jdbc:postgresql://${{Postgres.PGHOST}}:${{Postgres.PGPORT}}/${{Postgres.PGDATABASE}}` |
| `SPRING_DATASOURCE_USERNAME` | `${{Postgres.PGUSER}}` |
| `SPRING_DATASOURCE_PASSWORD` | `${{Postgres.PGPASSWORD}}` |
| `REDIS_URL` | `${{Redis.REDIS_URL}}` |
| `S3_ENDPOINT` | `https://<CLOUDFLARE_ACCOUNT_ID>.r2.cloudflarestorage.com` |
| `S3_ACCESS_KEY` | `<R2_ACCESS_KEY_ID>` |
| `S3_SECRET_KEY` | `<R2_SECRET_ACCESS_KEY>` |
| `S3_REGION` | `auto` |
| `S3_BUCKET_NAME` | `campusloop` |
| `S3_AUTO_CREATE_BUCKET` | `false` |
| `S3_CONFIGURE_LIFECYCLE` | `false` |
| `JWT_SECRET` | `<random-secret-at-least-32-chars>` |
| `ALLOWED_MAIL_DOMAIN` | `@tudublin.ie` |
| `CORS_ALLOWED_ORIGINS` | `http://localhost:*,http://127.0.0.1:*,https://*.rohovskyi.dev,https://*.pages.dev,null` |

### Option B: Render (`render.yaml` Blueprint)

1. In Render Dashboard -> **New -> Blueprint** and select this repository.
2. Render reads `render.yaml` to provision the Docker web service, PostgreSQL (`campusloop-db`), and Redis (`campusloop-redis`).
3. Fill in the prompted `sync: false` env vars:
   - `SPRING_DATASOURCE_URL`: `jdbc:postgresql://<render-db-host>:<port>/campusloop` (copy host/port from Render Postgres Info; note the `jdbc:` prefix).
   - `S3_ENDPOINT`, `S3_ACCESS_KEY`, `S3_SECRET_KEY` from Cloudflare R2.

### Option C: Fly.io

1. `fly launch --no-deploy` (uses `Dockerfile`).
2. Attach Fly Postgres + Upstash Redis (or external managed Postgres/Redis).
3. `fly secrets set SPRING_DATASOURCE_URL="jdbc:postgresql://..." SPRING_DATASOURCE_USERNAME="..." SPRING_DATASOURCE_PASSWORD="..." REDIS_URL="redis://..." S3_ENDPOINT="https://<account-id>.r2.cloudflarestorage.com" S3_ACCESS_KEY="..." S3_SECRET_KEY="..." S3_REGION="auto" S3_BUCKET_NAME="campusloop" S3_AUTO_CREATE_BUCKET="false" S3_CONFIGURE_LIFECYCLE="false" JWT_SECRET="..."`
4. `fly deploy`

---

## 3. Switch `campusloop-api.rohovskyi.dev` from Cloudflare Worker to Spring Boot

Currently `cloudflare-edge/wrangler.toml` binds `campusloop-api.rohovskyi.dev` as a Worker Custom Domain. To route traffic to Spring Boot instead:

1. **Remove the Worker custom domain route**:
   - In **Cloudflare Dashboard -> Workers & Pages -> `campusloop-backend` -> Settings -> Domains & Routes**, delete `campusloop-api.rohovskyi.dev` (or remove the `routes` block from `cloudflare-edge/wrangler.toml` before any future worker deploy).
2. **Add custom domain on your PaaS** (`campusloop-api.rohovskyi.dev`) and copy the target CNAME hostname provided by Railway / Render / Fly.io.
3. **Create the DNS CNAME record** in **Cloudflare Dashboard -> `rohovskyi.dev` -> DNS -> Records**:
   - Type: `CNAME`, Name: `campusloop-api`, Target: `<your-paas-hostname>`.
   - Ensure **Cloudflare Dashboard -> Network -> WebSockets** is **ON** so STOMP `wss://campusloop-api.rohovskyi.dev/ws` upgrades cleanly.
   - Set SSL/TLS mode to **Full (strict)**.

---

## 4. Local Full-Stack Docker Verification

Run the complete stack locally (PostgreSQL + Redis + MinIO + Spring Boot):

```powershell
docker compose up --build
```

---

## 5. Production Smoke-Test Commands

After `campusloop-api.rohovskyi.dev` points to Spring Boot:

```powershell
# 1. Public healthcheck
curl -i https://campusloop-api.rohovskyi.dev/api/v1/health

# 2. Live OpenAPI spec (should match api-docs-campusloop.json)
curl -s https://campusloop-api.rohovskyi.dev/v3/api-docs | Select-String "/api/v1/posts/feed"

# 3. Login & inspect JWT
$token = (Invoke-RestMethod -Method Post -Uri "https://campusloop-api.rohovskyi.dev/api/v1/auth/login" `
  -ContentType "application/json" `
  -Body '{"credentials":"<login_or_email>","password":"<password>"}').token

# 4. Verify endpoints missing from the old Cloudflare Worker
curl -H "Authorization: Bearer $token" https://campusloop-api.rohovskyi.dev/api/v1/posts/feed
curl -H "Authorization: Bearer $token" https://campusloop-api.rohovskyi.dev/api/v1/stories/feed
curl -H "Authorization: Bearer $token" https://campusloop-api.rohovskyi.dev/api/v1/channels/my-channels
```

To test STOMP WebSocket upgrade:
- Connect with any STOMP 1.2 client (or the `CampusMates` Android app pointing to `https://campusloop-api.rohovskyi.dev/`) to `wss://campusloop-api.rohovskyi.dev/ws`.
