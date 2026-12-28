# Spark

Dating for students. Node + Express + Neon (Postgres). One frontend file, no build step.

## Run it
1. Create a free project at neon.tech and copy the connection string.
2. `cp .env.example .env` and fill it in (keep `?sslmode=require` on the URL).
3. `npm install`
4. `export $(grep -v '^#' .env | xargs) && npm start` (or set the variables however your host does)
5. Open http://localhost:3000

Tables are created automatically on first start.

## Files
- `server.js`: the whole API (signup, login, profile, discover, swipe, matches, chat, block/report)
- `public/index.html`: the whole frontend

## Before launch
- Email verification (right now anyone can sign up with any address that matches `ALLOWED_DOMAINS`)
- Photos, password reset, an admin view of reports (`blocks` table has the reasons)

## Admin
Make yourself an admin by running this once in the Neon SQL editor (after signing up normally):

```sql
UPDATE users SET is_admin = true WHERE email = 'you@school.edu';
```

An **Admin** button then appears on your Me tab: stats, reports, users (search, suspend, ban, restore) and posts (remove). Every admin action is recorded in the `admin_log` table. Admins can't be suspended or banned from the app.
