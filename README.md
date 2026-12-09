# vhouse Backend

NestJS API for the vhouse maker community. It serves accounts, public maker profiles and their projects and posts, votes, build updates, feedback, help requests, and maker analytics. The web app lives in [vhouse](https://github.com/vhouse-community/vhouse).

## Local setup

Use Node.js 22.12 or later and npm. For a fresh checkout:

```sh
npm ci
cp .env.example .env
npm run db:setup
npm run seed
npm run dev
```

The API defaults to port 4000. Set `APP_ORIGIN` to the exact URL serving the frontend. The local seed is optional and contains fictional data.

Run `npm test` for integration tests and `npm run build` to compile. `GET /health` checks database connectivity.

For production, set `DATABASE_URL` to PostgreSQL and run `npm run db:migrate`. Set the deployed frontend origin in `APP_ORIGIN` and enable secure session cookies for HTTPS. Build with the production database configuration before starting the compiled API. The [deployment guide](https://github.com/vhouse-community/vhouse/blob/main/docs/DEPLOYMENT.md) covers Caddy and backups.

Manual sign-up sends a six-digit email code through Resend. Configure `RESEND_API_KEY`, a verified `RESEND_FROM` address, and independent random `AUTH_CODE_PEPPER` and `OAUTH_STATE_SECRET` values. Google and GitHub sign-in are enabled by `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GITHUB_CLIENT_ID`, and `GITHUB_CLIENT_SECRET`. Set each provider callback to `{APP_ORIGIN}/api/auth/oauth/{provider}/callback`, using `google` or `github` as the provider.

## Collaboration profiles and early ideas

`PATCH /auth/me` accepts optional `skills` (200 characters), `lookingFor` (500 characters), `availability` (`not_looking`, `open`, `cofounder`, `feedback`), and `contactUrl` (public HTTP(S) URL, or empty to remove). These fields appear in public maker responses; account email remains private. Apply migration `20261203000002_add_maker_collaboration` for existing PostgreSQL deployments.

Projects in `idea` or `building` stage may omit `website`. Other stages require a valid HTTP(S) URL. The starter API test covers profile validation, privacy and early idea publishing.

## Docker Compose

Development (PostgreSQL, migrations, API with source hot reload):

```sh
docker compose -f docker-compose.dev.yml up --build -d
docker compose -f docker-compose.dev.yml ps
curl --fail http://localhost:4100/health
```

Start the frontend's dev Compose afterwards and open http://localhost:3100. This API creates the shared `vhouse-development` network. Source is bind-mounted; node_modules and generated Prisma client use separate Docker volumes. PostgreSQL uses a persistent development volume and does not replace the host SQLite database. Startup applies migrations and does not seed automatically. Optional local fixtures: `docker compose -f docker-compose.dev.yml exec api npm run seed`.

Production: copy `docker.env.example` to `docker.env`, configure it, then run `docker compose --env-file docker.env up --build -d`. The canonical `compose.yaml` waits for database health and successful migrations. API and PostgreSQL are private; the frontend's production Compose joins `vhouse-production`. `docker-compose.yml` is an equivalent compatibility entry point. Production and development have separate database volumes.

After changing dependencies, run `docker compose -f docker-compose.dev.yml run --rm --no-deps api npm ci` and restart the API. Stop without deleting data using `docker compose -f docker-compose.dev.yml down`. Full instructions: [frontend Docker guide](https://github.com/vhouse-community/vhouse/blob/main/docs/DOCKER.md).
