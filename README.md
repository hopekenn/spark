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

## Reels (short videos)
Videos are stored in an S3-compatible bucket, not in Neon. Browsers upload straight to the bucket using short-lived signed links, and play back through signed links that expire after 2 hours, so the bucket stays private.

1. Create a bucket (for example Cloudflare R2) and an API token with read and write access to it.
2. Set `S3_BUCKET`, `S3_ENDPOINT`, `S3_REGION`, `S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY` (see `.env.example`).
3. Add a CORS rule to the bucket so browsers can upload and play:

```json
[{"AllowedOrigins":["https://your-site.com","http://localhost:3000"],"AllowedMethods":["GET","PUT","HEAD"],"AllowedHeaders":["Content-Type"],"MaxAgeSeconds":3600}]
```

4. `npm install`, restart the server.

Limits: 60 seconds and 50 MB per reel, MP4, MOV or WebM. Without the S3 settings the Reels tab shows "not set up yet" and everything else keeps working. Optional: add a lifecycle rule to delete objects under `reels/` that never finished uploading.
