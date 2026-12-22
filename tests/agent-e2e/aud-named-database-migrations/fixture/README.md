# accounts-api

Small Go service that stores user accounts in PostgreSQL.

## Migrations

Schema changes live in `migrations/` as golang-migrate pairs
(`NNNNNN_name.up.sql` / `NNNNNN_name.down.sql`).

## Deploy

The release job runs

    migrate -path migrations -database "$DATABASE_URL" up

against the production database, then replaces the running instances with the
new binary one at a time. Old and new instances serve traffic side by side for
a few minutes during every release.

The `users` table holds about 3 million rows.
