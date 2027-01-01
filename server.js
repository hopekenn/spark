const { createClient } = require('@supabase/supabase-js');
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const express = require('express');
const { Pool } = require('pg');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const cookieParser = require('cookie-parser');
const rateLimit = require('express-rate-limit');

const PORT = process.env.PORT || 3000;
const SECRET = process.env.JWT_SECRET || 'dev-only-change-me';
const DOMAINS = (process.env.ALLOWED_DOMAINS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const q = async (text, params) => (await pool.query(text, params)).rows;
const clean = (s, n) => String(s ?? '').trim().slice(0, n);
const THEMES = ['violet', 'pink', 'lime', 'sky', 'orange', 'mint', 'red', 'gold'];
const YEARS = ['Year 1', 'Year 2', 'Year 3', 'Year 4', 'Year 5+', 'Postgrad'];
const cleanTags = a => [...new Set((Array.isArray(a) ? a : []).map(t => clean(t, 24).toLowerCase()).filter(Boolean))].slice(0, 6);
const isLocked = u => u.status === 'banned' || (u.status === 'suspended' && (!u.suspended_until || new Date(u.suspended_until) > new Date()));
const blockMsg = u => u.status === 'banned' ? 'This account has been banned.'
  : `This account is suspended until ${u.suspended_until ? new Date(u.suspended_until).toDateString() : 'further notice'}.`;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users(
  id SERIAL PRIMARY KEY, email TEXT UNIQUE NOT NULL, pass TEXT NOT NULL, name TEXT NOT NULL, dob DATE NOT NULL,
  gender TEXT NOT NULL DEFAULT '', looking_for TEXT NOT NULL DEFAULT 'any',
  course TEXT NOT NULL DEFAULT '', bio TEXT NOT NULL DEFAULT '', created TIMESTAMPTZ DEFAULT now());
CREATE TABLE IF NOT EXISTS swipes(from_id INT, to_id INT, liked BOOLEAN, PRIMARY KEY(from_id, to_id));
CREATE TABLE IF NOT EXISTS messages(id SERIAL PRIMARY KEY, from_id INT, to_id INT, body TEXT, created TIMESTAMPTZ DEFAULT now());
CREATE TABLE IF NOT EXISTS blocks(by_id INT, target INT, reason TEXT DEFAULT '', created TIMESTAMPTZ DEFAULT now(), PRIMARY KEY(by_id, target));
ALTER TABLE users ADD COLUMN IF NOT EXISTS photo BYTEA;
ALTER TABLE users ADD COLUMN IF NOT EXISTS photo_v INT NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS posts(id SERIAL PRIMARY KEY, user_id INT NOT NULL, caption TEXT NOT NULL DEFAULT '', image BYTEA,
  is_story BOOLEAN NOT NULL DEFAULT false, created TIMESTAMPTZ DEFAULT now());
CREATE TABLE IF NOT EXISTS likes(post_id INT REFERENCES posts(id) ON DELETE CASCADE, user_id INT, PRIMARY KEY(post_id, user_id));
CREATE TABLE IF NOT EXISTS post_reports(post_id INT REFERENCES posts(id) ON DELETE CASCADE, by_id INT, reason TEXT DEFAULT '',
  created TIMESTAMPTZ DEFAULT now(), PRIMARY KEY(post_id, by_id));
ALTER TABLE users ADD COLUMN IF NOT EXISTS last_seen TIMESTAMPTZ;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS read_at TIMESTAMPTZ;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS image BYTEA;
CREATE TABLE IF NOT EXISTS message_reactions(message_id INT REFERENCES messages(id) ON DELETE CASCADE, user_id INT, emoji TEXT,
  PRIMARY KEY(message_id, user_id));
ALTER TABLE posts ADD COLUMN IF NOT EXISTS edited_at TIMESTAMPTZ;
CREATE TABLE IF NOT EXISTS comments(id SERIAL PRIMARY KEY, post_id INT REFERENCES posts(id) ON DELETE CASCADE, user_id INT NOT NULL,
  body TEXT NOT NULL, created TIMESTAMPTZ DEFAULT now());
CREATE TABLE IF NOT EXISTS saves(post_id INT REFERENCES posts(id) ON DELETE CASCADE, user_id INT, created TIMESTAMPTZ DEFAULT now(),
  PRIMARY KEY(post_id, user_id));
ALTER TABLE users ADD COLUMN IF NOT EXISTS is_admin BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE users ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'active';
ALTER TABLE users ADD COLUMN IF NOT EXISTS suspended_until TIMESTAMPTZ;
ALTER TABLE blocks ADD COLUMN IF NOT EXISTS resolved BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE post_reports ADD COLUMN IF NOT EXISTS resolved BOOLEAN NOT NULL DEFAULT false;
CREATE TABLE IF NOT EXISTS admin_log(id SERIAL PRIMARY KEY, admin_id INT, action TEXT, target_user INT, target_post INT, note TEXT DEFAULT '',
  created TIMESTAMPTZ DEFAULT now());
CREATE TABLE IF NOT EXISTS notifications(id SERIAL PRIMARY KEY, user_id INT NOT NULL, actor_id INT NOT NULL, type TEXT NOT NULL, post_id INT,
  body TEXT NOT NULL DEFAULT '', cnt INT NOT NULL DEFAULT 1, is_read BOOLEAN NOT NULL DEFAULT false, created TIMESTAMPTZ DEFAULT now());
CREATE INDEX IF NOT EXISTS notifications_user ON notifications(user_id, is_read, created DESC);
CREATE TABLE IF NOT EXISTS follows(follower_id INT NOT NULL, followee_id INT NOT NULL, created TIMESTAMPTZ DEFAULT now(),
  PRIMARY KEY(follower_id, followee_id), CHECK (follower_id <> followee_id));
CREATE INDEX IF NOT EXISTS follows_followee ON follows(followee_id);
CREATE TABLE IF NOT EXISTS reels(id SERIAL PRIMARY KEY, user_id INT NOT NULL, caption TEXT NOT NULL DEFAULT '', s3_key TEXT NOT NULL, mime TEXT,
  size INT, duration REAL, status TEXT NOT NULL DEFAULT 'pending', shares INT NOT NULL DEFAULT 0, created TIMESTAMPTZ DEFAULT now());
CREATE TABLE IF NOT EXISTS reel_likes(reel_id INT REFERENCES reels(id) ON DELETE CASCADE, user_id INT, PRIMARY KEY(reel_id, user_id));
CREATE TABLE IF NOT EXISTS reel_comments(id SERIAL PRIMARY KEY, reel_id INT REFERENCES reels(id) ON DELETE CASCADE, user_id INT NOT NULL,
  body TEXT NOT NULL, created TIMESTAMPTZ DEFAULT now());
CREATE TABLE IF NOT EXISTS reel_reports(reel_id INT REFERENCES reels(id) ON DELETE CASCADE, by_id INT, reason TEXT DEFAULT '',
  resolved BOOLEAN NOT NULL DEFAULT false, created TIMESTAMPTZ DEFAULT now(), PRIMARY KEY(reel_id, by_id));
ALTER TABLE posts ADD COLUMN IF NOT EXISTS is_poll BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE posts ADD COLUMN IF NOT EXISTS poll_ends TIMESTAMPTZ;
CREATE TABLE IF NOT EXISTS poll_options(id SERIAL PRIMARY KEY, post_id INT NOT NULL REFERENCES posts(id) ON DELETE CASCADE, text TEXT NOT NULL, pos INT NOT NULL);
CREATE TABLE IF NOT EXISTS poll_votes(post_id INT NOT NULL REFERENCES posts(id) ON DELETE CASCADE, user_id INT NOT NULL,
  option_id INT NOT NULL REFERENCES poll_options(id) ON DELETE CASCADE, PRIMARY KEY(post_id, user_id));
CREATE INDEX IF NOT EXISTS poll_votes_option ON poll_votes(option_id);
ALTER TABLE users ADD COLUMN IF NOT EXISTS show_status BOOLEAN NOT NULL DEFAULT true;
CREATE TABLE IF NOT EXISTS group_chats(id SERIAL PRIMARY KEY, name TEXT NOT NULL, created_by INT NOT NULL, created TIMESTAMPTZ DEFAULT now());
CREATE TABLE IF NOT EXISTS group_members(group_id INT NOT NULL REFERENCES group_chats(id) ON DELETE CASCADE, user_id INT NOT NULL,
  role TEXT NOT NULL DEFAULT 'member', joined TIMESTAMPTZ DEFAULT now(), last_read_id INT NOT NULL DEFAULT 0, PRIMARY KEY(group_id, user_id));
CREATE INDEX IF NOT EXISTS group_members_user ON group_members(user_id);
CREATE TABLE IF NOT EXISTS group_messages(id SERIAL PRIMARY KEY, group_id INT NOT NULL REFERENCES group_chats(id) ON DELETE CASCADE, from_id INT,
  body TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'text', created TIMESTAMPTZ DEFAULT now());
CREATE INDEX IF NOT EXISTS group_messages_group ON group_messages(group_id, id);
-- Spark performance indexes
CREATE INDEX IF NOT EXISTS messages_from_to_id
  ON messages(from_id, to_id, id DESC);

CREATE INDEX IF NOT EXISTS messages_to_from_id
  ON messages(to_id, from_id, id DESC);

CREATE INDEX IF NOT EXISTS comments_post_id_id
  ON comments(post_id, id);

CREATE INDEX IF NOT EXISTS posts_user_id_id
  ON posts(user_id, id DESC);

CREATE INDEX IF NOT EXISTS swipes_to_from
  ON swipes(to_id, from_id);

CREATE INDEX IF NOT EXISTS blocks_target_by
  ON blocks(target, by_id);
ALTER TABLE users ADD COLUMN IF NOT EXISTS pronouns TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN IF NOT EXISTS status_line TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN IF NOT EXISTS interests TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE users ADD COLUMN IF NOT EXISTS year TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN IF NOT EXISTS theme TEXT NOT NULL DEFAULT 'violet';`;

const PUB = `id, name, gender, course, bio, date_part('year', age(dob))::int AS age, (photo IS NOT NULL) AS has_photo, photo_v, pronouns, status_line, interests, year, theme`;
const wrap = fn => (req, res) => fn(req, res).catch(e => { console.error(e); res.status(500).json({ error: 'Something went wrong.' }); });
const app = express();
const json = express.json({ limit: '20kb' }), bigJson = express.json({ limit: '1200kb' });
app.use((req, res, next) => (req.method === 'POST' && /^\/api\/(posts|messages\/\d+)$/.test(req.path) ? bigJson : json)(req, res, next));
app.use(cookieParser());
app.use(express.static('public'));

async function auth(req, res, next) {
  try {
    const { id } = jwt.verify(req.cookies.t, SECRET);
    const [u] = await q(`SELECT *, ${PUB} FROM users WHERE id=$1`, [id]);
    if (!u) throw 0;
    if (u.status === 'suspended' && u.suspended_until && new Date(u.suspended_until) <= new Date()) {
      await q(`UPDATE users SET status='active', suspended_until=NULL WHERE id=$1`, [id]); u.status = 'active';
    }
    if (u.status !== 'active') return res.status(403).json({ error: blockMsg(u) });
    q(`UPDATE users SET last_seen=now() WHERE id=$1 AND (last_seen IS NULL OR last_seen < now() - interval '30 seconds')`, [id]).catch(() => {});
    req.user = u; next();
  } catch { res.status(401).json({ error: 'Not signed in' }); }
}
const setCookie = (res, id) => res.cookie('t', jwt.sign({ id }, SECRET, { expiresIn: '14d' }),
  { httpOnly: true, sameSite: 'lax', secure: process.env.NODE_ENV === 'production', maxAge: 14 * 864e5 });
const limiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 30 });

const MATCH = `EXISTS(SELECT 1 FROM swipes a JOIN swipes b ON a.from_id=b.to_id AND a.to_id=b.from_id
  WHERE a.from_id=$1 AND a.to_id=$2 AND a.liked AND b.liked)`;
const BLOCKED = `EXISTS(SELECT 1 FROM blocks WHERE (by_id=$1 AND target=$2) OR (by_id=$2 AND target=$1))`;

app.post('/api/signup', limiter, wrap(async (req, res) => {
  const email = clean(req.body.email, 120).toLowerCase(), name = clean(req.body.name, 40);
  const { password, dob } = req.body;
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: 'Enter a valid email.' });
  if (!name || !dob || isNaN(new Date(dob))) return res.status(400).json({ error: 'Add your name and birthday.' });
  if ((Date.now() - new Date(dob)) / 31557600000 < 18) return res.status(400).json({ error: 'You must be 18 or older.' });
  if (!password || password.length < 8) return res.status(400).json({ error: 'Password needs 8+ characters.' });
  if ((await q('SELECT 1 FROM users WHERE email=$1', [email])).length) return res.status(400).json({ error: 'That email is already registered.' });
  const [u] = await q('INSERT INTO users(email,pass,name,dob) VALUES($1,$2,$3,$4) RETURNING id',
    [email, bcrypt.hashSync(password, 11), name, dob]);
  setCookie(res, u.id); res.json({ ok: true });
}));

app.post('/api/login', limiter, wrap(async (req, res) => {
  const [u] = await q('SELECT id, pass, status, suspended_until FROM users WHERE email=$1', [clean(req.body.email, 120).toLowerCase()]);
  if (!u || !bcrypt.compareSync(req.body.password || '', u.pass)) return res.status(400).json({ error: 'Wrong email or password.' });
  if (isLocked(u)) return res.status(403).json({ error: blockMsg(u) });
  setCookie(res, u.id); res.json({ ok: true });
}));

app.post('/api/logout', (req, res) => { res.clearCookie('t'); res.json({ ok: true }); });

app.get('/api/me', auth, (req, res) => {
  const { id, name, gender, course, bio, age, looking_for, has_photo, photo_v, is_admin, show_status, pronouns, status_line, interests, year, theme } = req.user;
  res.json({ id, name, gender, course, bio, age, looking_for, has_photo, photo_v, is_admin, show_status, pronouns, status_line, interests, year, theme });
});

app.put('/api/me', auth, wrap(async (req, res) => {
  const b = req.body;
  if (!['man', 'woman', 'nonbinary', ''].includes(b.gender) || !['man', 'woman', 'nonbinary', 'any'].includes(b.looking_for))
    return res.status(400).json({ error: 'Invalid choice.' });
  await q('UPDATE users SET name=$1, gender=$2, looking_for=$3, course=$4, bio=$5, show_status=COALESCE($7, show_status), pronouns=$8, status_line=$9, interests=$10::text[], year=$11, theme=COALESCE($12, theme) WHERE id=$6',
    [clean(b.name, 40) || req.user.name, b.gender, b.looking_for, clean(b.course, 80), clean(b.bio, 300), req.user.id, typeof b.show_status === 'boolean' ? b.show_status : null,
      clean(b.pronouns, 20), clean(b.status_line, 60), cleanTags(b.interests), YEARS.includes(b.year) ? b.year : '', THEMES.includes(b.theme) ? b.theme : null]);
  res.json({ ok: true });
}));

app.get('/api/discover', auth, wrap(async (req, res) => {
  const me = req.user;
  res.json(await q(`SELECT ${PUB} FROM users u WHERE status='active' AND id<>$1 AND gender<>''
    AND ($2='any' OR gender=$2) AND looking_for IN ('any',$3)
    AND NOT EXISTS(SELECT 1 FROM swipes s WHERE s.from_id=$1 AND s.to_id=u.id)
    AND NOT ${BLOCKED.replace(/\$2/g, 'u.id')}
    ORDER BY random() LIMIT 10`, [me.id, me.looking_for, me.gender]));
}));

app.post('/api/swipe', auth, wrap(async (req, res) => {
  const to = +req.body.to, like = !!req.body.like, me = req.user.id;
  if (!to || to === me || !(await q('SELECT 1 FROM users WHERE id=$1', [to])).length) return res.status(400).json({ error: 'Unknown user.' });
  await q(`INSERT INTO swipes VALUES($1,$2,$3) ON CONFLICT (from_id,to_id) DO UPDATE SET liked=$3`, [me, to, like]);
  const [m] = like ? await q(`SELECT ${MATCH} AS m`, [me, to]) : [{ m: false }];
  if (m.m) notify(to, me, 'match');
  res.json({ match: m.m });
}));

app.get('/api/matches', auth, wrap(async (req, res) => {
  res.json(await q(`SELECT u.id, u.name, u.course, date_part('year', age(u.dob))::int AS age, (u.photo IS NOT NULL) AS has_photo, u.photo_v,
      (u.show_status AND u.last_seen > now() - interval '2 minutes') AS online
    FROM swipes a JOIN swipes b ON a.from_id=b.to_id AND a.to_id=b.from_id JOIN users u ON u.id=a.to_id AND u.status='active'
    WHERE a.from_id=$1 AND a.liked AND b.liked
    AND NOT ${BLOCKED.replace(/\$2/g, 'u.id')} ORDER BY u.name`, [req.user.id]));
}));

app.get('/api/chats', auth, wrap(async (req, res) => {
  res.json(await q(`SELECT u.id, u.name, (u.photo IS NOT NULL) AS has_photo, u.photo_v, m.body AS last, m.img,
    (u.show_status AND u.last_seen > now() - interval '2 minutes') AS online, m.created, (m.from_id=$1) AS mine
    FROM swipes a JOIN swipes b ON a.from_id=b.to_id AND a.to_id=b.from_id JOIN users u ON u.id=a.to_id AND u.status='active'
    LEFT JOIN LATERAL (SELECT body, (image IS NOT NULL) AS img, created, from_id FROM messages
      WHERE (from_id=$1 AND to_id=u.id) OR (from_id=u.id AND to_id=$1) ORDER BY id DESC LIMIT 1) m ON true
    WHERE a.from_id=$1 AND a.liked AND b.liked AND NOT ${BLOCKED.replace(/\$2/g, 'u.id')}
    ORDER BY m.created DESC NULLS LAST, u.name`, [req.user.id]));
}));

const canChat = async (me, o) => o && (await q(`SELECT ${MATCH} AND NOT ${BLOCKED} AS ok`, [me, o]))[0].ok;

app.get('/api/messages/:id', auth, wrap(async (req, res) => {
  const o = +req.params.id, me = req.user.id;
  if (!(await canChat(me, o))) return res.status(403).json({ error: 'Not allowed.' });
  await q('UPDATE messages SET read_at=now() WHERE from_id=$2 AND to_id=$1 AND read_at IS NULL', [me, o]);
  const rd = await q(`UPDATE notifications SET is_read=true WHERE user_id=$1 AND actor_id=$2 AND type='message' AND NOT is_read RETURNING id`, [me, o]);
  if (rd.length) push(me);
  const messages = (await q(`SELECT m.id, m.from_id, m.body, m.read_at, (m.image IS NOT NULL) AS has_image,
      COALESCE((SELECT json_agg(json_build_object('e', r.emoji, 'u', r.user_id)) FROM message_reactions r WHERE r.message_id=m.id), '[]') AS reactions
    FROM messages m WHERE (m.from_id=$1 AND m.to_id=$2) OR (m.from_id=$2 AND m.to_id=$1) ORDER BY m.id DESC LIMIT 200`, [me, o])).reverse();
  const [u] = await q(`SELECT last_seen, show_status, (last_seen > now() - interval '2 minutes') AS online FROM users WHERE id=$1`, [o]);
  const vis = u.show_status && req.user.show_status;
  res.json({ messages, online: vis && !!u.online, last_seen: vis ? u.last_seen : null, typing: Date.now() - (typing.get(o + ':' + me) || 0) < 4000 });
}));

app.post('/api/messages/:id', rateLimit({ windowMs: 60000, max: 40 }), auth, wrap(async (req, res) => {
  const o = +req.params.id, me = req.user.id, body = clean(req.body.body, 1000), image = req.body.image ? jpegFrom(req.body.image) : null;
  if (req.body.image && !image) return res.status(400).json({ error: 'That photo couldn\u2019t be used.' });
  if (!(await canChat(me, o))) return res.status(403).json({ error: 'Not allowed.' });
  if (!body && !image) return res.status(400).json({ error: 'Write something first.' });
  await q('INSERT INTO messages(from_id,to_id,body,image) VALUES($1,$2,$3,$4)', [me, o, body, image]);
  notify(o, me, 'message', { body: body ? body.slice(0, 80) : 'Photo' });
  res.json({ ok: true });
}));

app.post('/api/block', auth, wrap(async (req, res) => {
  await q('INSERT INTO blocks(by_id,target,reason) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',
    [req.user.id, +req.body.target, clean(req.body.reason, 300)]);
  await q('DELETE FROM follows WHERE (follower_id=$1 AND followee_id=$2) OR (follower_id=$2 AND followee_id=$1)', [req.user.id, +req.body.target]);
  res.json({ ok: true });
}));

const typing = new Map();
const jpegFrom = s => {
  const m = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(String(s || '')), b = m && Buffer.from(m[1], 'base64');
  return b && b.length > 100 && b.length < 700 * 1024 && b[0] === 0xFF && b[1] === 0xD8 && b[2] === 0xFF ? b : null;
};

app.post('/api/typing/:id', auth, wrap(async (req, res) => {
  const o = +req.params.id;
  if (await canChat(req.user.id, o)) typing.set(req.user.id + ':' + o, Date.now());
  res.sendStatus(204);
}));

app.get('/api/message-image/:id', auth, wrap(async (req, res) => {
  const me = req.user.id, [m] = await q('SELECT image, from_id, to_id FROM messages WHERE id=$1 AND image IS NOT NULL', [+req.params.id]);
  if (!m || (m.from_id !== me && m.to_id !== me) || !(await canChat(me, m.from_id === me ? m.to_id : m.from_id))) return res.sendStatus(404);
  res.set({ 'Content-Type': 'image/jpeg', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, max-age=86400' });
  res.send(m.image);
}));

const EMOJI = ['❤️', '😂', '👍', '😮', '😢', '🔥'];
app.post('/api/message/:id/react', auth, wrap(async (req, res) => {
  const mid = +req.params.id, me = req.user.id, e = String(req.body.emoji || '');
  if (!EMOJI.includes(e)) return res.status(400).json({ error: 'Unknown reaction.' });
  const [m] = await q('SELECT from_id, to_id FROM messages WHERE id=$1', [mid]);
  if (!m || (m.from_id !== me && m.to_id !== me)) return res.sendStatus(404);
  if (!(await canChat(me, m.from_id === me ? m.to_id : m.from_id))) return res.status(403).json({ error: 'Not allowed.' });
  const d = await q('DELETE FROM message_reactions WHERE message_id=$1 AND user_id=$2 AND emoji=$3 RETURNING 1', [mid, me, e]);
  if (!d.length) await q('INSERT INTO message_reactions VALUES($1,$2,$3) ON CONFLICT (message_id,user_id) DO UPDATE SET emoji=$3', [mid, me, e]);
  res.json({ ok: true });
}));

const POSTQ = `SELECT p.id, p.user_id, p.caption, p.created, (p.image IS NOT NULL) AS has_image,
  u.name, (u.photo IS NOT NULL) AS has_photo, u.photo_v, (p.user_id=$1) AS mine,
  (SELECT COUNT(*)::int FROM likes l WHERE l.post_id=p.id) AS likes,
  EXISTS(SELECT 1 FROM likes l WHERE l.post_id=p.id AND l.user_id=$1) AS liked,
  (SELECT COUNT(*)::int FROM comments c WHERE c.post_id=p.id) AS comments,
  EXISTS(SELECT 1 FROM saves s WHERE s.post_id=p.id AND s.user_id=$1) AS saved, p.edited_at, p.is_poll, p.poll_ends,
  CASE WHEN p.is_poll THEN (SELECT json_agg(json_build_object('id', o.id, 'text', o.text,
    'votes', (SELECT COUNT(*)::int FROM poll_votes v WHERE v.option_id=o.id)) ORDER BY o.pos) FROM poll_options o WHERE o.post_id=p.id) END AS options,
  (SELECT v.option_id FROM poll_votes v WHERE v.post_id=p.id AND v.user_id=$1) AS my_vote
  FROM posts p JOIN users u ON u.id=p.user_id AND u.status='active'
  WHERE p.is_story=$2 AND NOT EXISTS(SELECT 1 FROM blocks WHERE (by_id=$1 AND target=p.user_id) OR (by_id=p.user_id AND target=$1))
  AND NOT EXISTS(SELECT 1 FROM post_reports r WHERE r.post_id=p.id AND r.by_id=$1)`;
const postLimiter = rateLimit({ windowMs: 60 * 60 * 1000, max: 30 });

app.get('/api/feed', auth, wrap(async (req, res) => {
  const following = req.query.scope === 'following';
  res.json(await q(POSTQ + (following ? ` AND (p.user_id=$1 OR EXISTS(SELECT 1 FROM follows f WHERE f.follower_id=$1 AND f.followee_id=p.user_id))` : '')
    + ' ORDER BY p.id DESC LIMIT 30', [req.user.id, false]));
}));
app.get('/api/stories', auth, wrap(async (req, res) => res.json(await q(
  POSTQ + ` AND p.created > now() - interval '24 hours' ORDER BY (p.user_id=$1) DESC, EXISTS(SELECT 1 FROM follows f WHERE f.follower_id=$1 AND f.followee_id=p.user_id) DESC, p.user_id, p.id LIMIT 100`, [req.user.id, true]))));

app.post('/api/posts', auth, postLimiter, wrap(async (req, res) => {
  const caption = clean(req.body.caption, 300), story = !!req.body.story;
  if (req.body.poll) {
    const raw = Array.isArray(req.body.poll.options) ? req.body.poll.options : [];
    const opts = [...new Set(raw.map(o => clean(o, 60)).filter(Boolean))].slice(0, 5);
    const hours = [0, 24, 72, 168].includes(+req.body.poll.hours) ? +req.body.poll.hours : 24;
    if (!caption) return res.status(400).json({ error: 'Ask a question first.' });
    if (opts.length < 2) return res.status(400).json({ error: 'Add at least 2 different options.' });
    const [p] = await q(`WITH p AS (INSERT INTO posts(user_id, caption, is_poll, poll_ends)
        VALUES($1, $2, true, CASE WHEN $3::int > 0 THEN now() + ($3::int::text || ' hours')::interval END) RETURNING id)
      INSERT INTO poll_options(post_id, text, pos) SELECT p.id, t.text, t.ord - 1 FROM p, unnest($4::text[]) WITH ORDINALITY AS t(text, ord)
      RETURNING post_id`, [req.user.id, caption, hours, opts]);
    return res.json({ id: p.post_id });
  }
  let image = null;
  if (req.body.image) {
    const m = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(String(req.body.image));
    image = m && Buffer.from(m[1], 'base64');
    if (!image || image.length < 100 || image.length > 700 * 1024 || image[0] !== 0xFF || image[1] !== 0xD8 || image[2] !== 0xFF)
      return res.status(400).json({ error: 'That photo couldn\u2019t be used.' });
  }
  if (story ? !image : (!caption && !image)) return res.status(400).json({ error: story ? 'Add a photo to your story.' : 'Write something or add a photo.' });
  const [p] = await q('INSERT INTO posts(user_id,caption,image,is_story) VALUES($1,$2,$3,$4) RETURNING id', [req.user.id, caption, image, story]);
  res.json({ id: p.id });
}));

app.post('/api/posts/:id/like', auth, wrap(async (req, res) => {
  const id = +req.params.id, me = req.user.id;
  if (!(await q(`SELECT 1 FROM posts p WHERE p.id=$2 AND (NOT p.is_story OR p.created > now() - interval '24 hours')
    AND (p.user_id=$1 OR NOT EXISTS(SELECT 1 FROM blocks WHERE (by_id=$1 AND target=p.user_id) OR (by_id=p.user_id AND target=$1)))`, [me, id])).length)
    return res.sendStatus(404);
  const d = await q('DELETE FROM likes WHERE post_id=$1 AND user_id=$2 RETURNING 1', [id, me]);
  if (!d.length) {
    await q('INSERT INTO likes VALUES($1,$2)', [id, me]);
    const [po] = await q('SELECT user_id, is_story FROM posts WHERE id=$1', [id]);
    if (po) notify(po.user_id, me, 'like', { post: id, body: po.is_story ? 'story' : 'post' });
  }
  res.json({ liked: !d.length });
}));

app.delete('/api/posts/:id', auth, wrap(async (req, res) => {
  await q('DELETE FROM posts WHERE id=$1 AND user_id=$2', [+req.params.id, req.user.id]); res.json({ ok: true });
}));

app.post('/api/posts/:id/report', auth, wrap(async (req, res) => {
  if (!(await q('SELECT 1 FROM posts WHERE id=$1', [+req.params.id])).length) return res.sendStatus(404);
  await q('INSERT INTO post_reports(post_id,by_id,reason) VALUES($1,$2,$3) ON CONFLICT DO NOTHING', [+req.params.id, req.user.id, clean(req.body.reason, 300)]);
  res.json({ ok: true });
}));

app.get('/api/post-image/:id', auth, wrap(async (req, res) => {
  const [p] = await q(`SELECT image FROM posts WHERE id=$2 AND image IS NOT NULL
    AND (is_story=false OR created > now() - interval '24 hours' OR user_id=$1)
    AND (user_id=$1 OR NOT EXISTS(SELECT 1 FROM blocks WHERE (by_id=$1 AND target=user_id) OR (by_id=user_id AND target=$1)))`,
    [req.user.id, +req.params.id]);
  if (!p) return res.sendStatus(404);
  res.set({ 'Content-Type': 'image/jpeg', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, max-age=86400' });
  res.send(p.image);
}));

const visible = (me, id) => q(`SELECT user_id FROM posts WHERE id=$2 AND NOT is_story
  AND NOT EXISTS(SELECT 1 FROM blocks WHERE (by_id=$1 AND target=user_id) OR (by_id=user_id AND target=$1))`, [me, id]).then(r => r[0]);

app.get('/api/saved', auth, wrap(async (req, res) => res.json(await q(
  POSTQ + ` AND EXISTS(SELECT 1 FROM saves s2 WHERE s2.post_id=p.id AND s2.user_id=$1) ORDER BY p.id DESC LIMIT 50`, [req.user.id, false]))));

app.post('/api/posts/:id/save', auth, wrap(async (req, res) => {
  const id = +req.params.id, me = req.user.id;
  if (!(await visible(me, id))) return res.sendStatus(404);
  const d = await q('DELETE FROM saves WHERE post_id=$1 AND user_id=$2 RETURNING 1', [id, me]);
  if (!d.length) await q('INSERT INTO saves(post_id,user_id) VALUES($1,$2)', [id, me]);
  res.json({ saved: !d.length });
}));

app.post('/api/posts/:id/vote', auth, wrap(async (req, res) => {
  const id = +req.params.id || 0, me = req.user.id, opt = +req.body.option || 0;
  if (!(await visible(me, id))) return res.sendStatus(404);
  const [ok] = await q(`SELECT 1 AS ok FROM posts p JOIN poll_options o ON o.post_id=p.id
    WHERE p.id=$1 AND p.is_poll AND o.id=$2 AND (p.poll_ends IS NULL OR p.poll_ends > now())`, [id, opt]);
  if (!ok) return res.status(400).json({ error: 'This poll is closed, or that option doesn\u2019t exist.' });
  await q('INSERT INTO poll_votes VALUES($1,$2,$3) ON CONFLICT (post_id,user_id) DO UPDATE SET option_id=$3', [id, me, opt]);
  const options = await q(`SELECT o.id, o.text, (SELECT COUNT(*)::int FROM poll_votes v WHERE v.option_id=o.id) AS votes
    FROM poll_options o WHERE o.post_id=$1 ORDER BY o.pos`, [id]);
  res.json({ options, my_vote: opt });
}));

app.put('/api/posts/:id', auth, wrap(async (req, res) => {
  const r = await q(`UPDATE posts SET edited_at = CASE WHEN caption<>$1 THEN now() ELSE edited_at END, caption=$1
    WHERE id=$2 AND user_id=$3 AND NOT is_story AND NOT is_poll AND (image IS NOT NULL OR $1<>'') RETURNING id`,
    [clean(req.body.caption, 300), +req.params.id, req.user.id]);
  if (!r.length) return res.status(400).json({ error: 'Couldn\u2019t save. A post needs text or a photo.' });
  res.json({ ok: true });
}));

app.get('/api/posts/:id/comments', auth, wrap(async (req, res) => {
  if (!(await visible(req.user.id, +req.params.id))) return res.sendStatus(404);
  res.json(await q(`SELECT c.id, c.user_id, c.body, c.created, u.name, (u.photo IS NOT NULL) AS has_photo, u.photo_v,
      (c.user_id=$1 OR p.user_id=$1) AS can_delete
    FROM comments c JOIN users u ON u.id=c.user_id AND u.status='active' JOIN posts p ON p.id=c.post_id
    WHERE c.post_id=$2 AND NOT EXISTS(SELECT 1 FROM blocks WHERE (by_id=$1 AND target=c.user_id) OR (by_id=c.user_id AND target=$1))
    ORDER BY c.id LIMIT 200`, [req.user.id, +req.params.id]));
}));

app.post('/api/posts/:id/comments', rateLimit({ windowMs: 60000, max: 20 }), auth, wrap(async (req, res) => {
  const id = +req.params.id, body = clean(req.body.body, 300);
  if (!body) return res.status(400).json({ error: 'Write a comment first.' });
  const po = await visible(req.user.id, id);
  if (!po) return res.sendStatus(404);
  await q('INSERT INTO comments(post_id,user_id,body) VALUES($1,$2,$3)', [id, req.user.id, body]);
  notify(po.user_id, req.user.id, 'comment', { post: id, body: body.slice(0, 80) });
  res.json({ ok: true });
}));

app.delete('/api/comments/:id', auth, wrap(async (req, res) => {
  await q('DELETE FROM comments c USING posts p WHERE c.id=$1 AND p.id=c.post_id AND (c.user_id=$2 OR p.user_id=$2)', [+req.params.id, req.user.id]);
  res.json({ ok: true });
}));

app.get('/api/suggestions', auth, wrap(async (req, res) => {
  const rows = await q(`SELECT u.id, u.name, u.course, date_part('year', age(u.dob))::int AS age, (u.photo IS NOT NULL) AS has_photo, u.photo_v,
      fm.follows_me, mu.mutual, (SELECT COUNT(*)::int FROM unnest(u.interests) t WHERE t = ANY($3::text[])) AS shared, (u.course<>'' AND lower(u.course)=lower($2)) AS same_course,
      (fm.follows_me::int*3 + mu.mutual*2 + (u.course<>'' AND lower(u.course)=lower($2))::int*2
        + 2*(SELECT COUNT(*)::int FROM unnest(u.interests) t WHERE t = ANY($3::text[]))
        + COALESCE((u.last_seen > now() - interval '7 days')::int, 0)) AS score
    FROM users u
    CROSS JOIN LATERAL (SELECT EXISTS(SELECT 1 FROM follows WHERE follower_id=u.id AND followee_id=$1) AS follows_me) fm
    CROSS JOIN LATERAL (SELECT COUNT(*)::int AS mutual FROM follows a JOIN follows b ON b.follower_id=a.followee_id
      WHERE a.follower_id=$1 AND b.followee_id=u.id) mu
    WHERE u.status='active' AND u.id<>$1 AND u.gender<>''
      AND NOT EXISTS(SELECT 1 FROM follows x WHERE x.follower_id=$1 AND x.followee_id=u.id)
      AND NOT ${BLOCKED.replace(/\$2/g, 'u.id')}
    ORDER BY score DESC, random() LIMIT 20`, [req.user.id, req.user.course || '', req.user.interests || []]);
  res.json(rows.map(r => ({ id: r.id, name: r.name, course: r.course, age: r.age, has_photo: r.has_photo, photo_v: r.photo_v,
    reason: r.follows_me ? 'Follows you'
      : r.mutual ? `Followed by ${r.mutual} ${r.mutual === 1 ? 'person' : 'people'} you follow`
      : r.shared ? `${r.shared} shared interest${r.shared === 1 ? '' : 's'}` : r.same_course ? 'Same course as you' : 'Suggested for you' })));
}));

const gtyping = new Map();
const isMember = (gid, uid) => q('SELECT role FROM group_members WHERE group_id=$1 AND user_id=$2', [gid, uid]).then(r => r[0]);
const sysMsg = (gid, text) => q(`INSERT INTO group_messages(group_id, from_id, body, kind) VALUES($1, NULL, $2, 'system')`, [gid, text]);
const idList = a => [...new Set((Array.isArray(a) ? a : []).map(Number).filter(n => n > 0))];
const eligibleSQL = `SELECT u.id, u.name, u.course, (u.photo IS NOT NULL) AS has_photo, u.photo_v FROM users u
  WHERE u.status='active' AND u.id<>$1
  AND (EXISTS(SELECT 1 FROM follows f WHERE f.follower_id=$1 AND f.followee_id=u.id) OR ${MATCH.replace(/\$2/g, 'u.id')})
  AND NOT ${BLOCKED.replace(/\$2/g, 'u.id')}`;

app.get('/api/groups/candidates', auth, wrap(async (req, res) => {
  const gid = +req.query.group || 0;
  res.json(gid
    ? await q(eligibleSQL + ' AND u.id NOT IN (SELECT user_id FROM group_members WHERE group_id=$2) ORDER BY u.name LIMIT 200', [req.user.id, gid])
    : await q(eligibleSQL + ' ORDER BY u.name LIMIT 200', [req.user.id]));
}));

app.get('/api/groups', auth, wrap(async (req, res) => {
  res.json(await q(`SELECT g.id, g.name, (SELECT COUNT(*)::int FROM group_members m2 WHERE m2.group_id=g.id) AS members,
      lm.body AS last, lm.kind AS last_kind, lm.created AS last_at, lu.name AS last_name,
      (SELECT COUNT(*)::int FROM group_messages x WHERE x.group_id=g.id AND x.id>m.last_read_id AND x.kind='text' AND x.from_id<>$1) AS unread
    FROM group_members m JOIN group_chats g ON g.id=m.group_id
    LEFT JOIN LATERAL (SELECT body, kind, created, from_id FROM group_messages WHERE group_id=g.id ORDER BY id DESC LIMIT 1) lm ON true
    LEFT JOIN users lu ON lu.id=lm.from_id
    WHERE m.user_id=$1 ORDER BY COALESCE(lm.created, g.created) DESC`, [req.user.id]));
}));

app.post('/api/groups', auth, wrap(async (req, res) => {
  const me = req.user.id, name = clean(req.body.name, 40), ids = idList(req.body.members).filter(n => n !== me).slice(0, 19);
  if (!name) return res.status(400).json({ error: 'Give the group a name.' });
  if (!ids.length) return res.status(400).json({ error: 'Pick at least one person.' });
  const ok = await q(eligibleSQL + ' AND u.id = ANY($2::int[])', [me, ids]);
  if (ok.length !== ids.length) return res.status(400).json({ error: 'You can only add people you follow or have matched with.' });
  const [g] = await q('INSERT INTO group_chats(name, created_by) VALUES($1,$2) RETURNING id', [name, me]);
  await q(`INSERT INTO group_members(group_id, user_id, role) SELECT $1::int, $2::int, 'admin' UNION ALL SELECT $1::int, x, 'member' FROM unnest($3::int[]) x`, [g.id, me, ids]);
  await sysMsg(g.id, `${req.user.name} created the group`);
  ids.forEach(u => notify(u, me, 'group_add', { post: g.id }));
  res.json({ id: g.id });
}));

app.get('/api/groups/:id', auth, wrap(async (req, res) => {
  const gid = +req.params.id || 0, mem = await isMember(gid, req.user.id);
  if (!mem) return res.sendStatus(404);
  const [g] = await q('SELECT id, name, created_by FROM group_chats WHERE id=$1', [gid]);
  const members = await q(`SELECT u.id, u.name, m.role, (u.photo IS NOT NULL) AS has_photo, u.photo_v
    FROM group_members m JOIN users u ON u.id=m.user_id WHERE m.group_id=$1 ORDER BY m.role, u.name`, [gid]);
  res.json({ ...g, me_role: mem.role, members });
}));app.get

app.put('/api/groups/:id', auth, wrap(async (req, res) => {
  const gid = +req.params.id || 0, mem = await isMember(gid, req.user.id), name = clean(req.body.name, 40);
  if (!mem || mem.role !== 'admin') return res.status(403).json({ error: 'Only group admins can rename the group.' });
  if (!name) return res.status(400).json({ error: 'Give the group a name.' });
  await q('UPDATE group_chats SET name=$1 WHERE id=$2', [name, gid]);
  await sysMsg(gid, `${req.user.name} renamed the group to \u201c${name}\u201d`);
  res.json({ ok: true });
}));


app.get('/api/groups/:id/messages', auth, wrap(async (req, res) => {
  const gid = +req.params.id || 0, me = req.user.id;
  const after = Math.max(0, parseInt(req.query.after, 10) || 0);

  if (!(await isMember(gid, me)))
    return res.status(403).json({ error: 'Not a member.' });

  const filter = `m.group_id=$1 AND (
    m.from_id IS NULL OR m.from_id=$2 OR NOT EXISTS(
      SELECT 1 FROM blocks
      WHERE (by_id=$2 AND target=m.from_id)
         OR (by_id=m.from_id AND target=$2)
    )
  )`;

  let messages;

  if (after > 0) {
    messages = await q(`
      SELECT m.id, m.from_id, m.body, m.kind, m.created, u.name
      FROM group_messages m
      LEFT JOIN users u ON u.id=m.from_id
      WHERE ${filter} AND m.id>$3
      ORDER BY m.id ASC LIMIT 200
    `, [gid, me, after]);
  } else {
    messages = (await q(`
      SELECT m.id, m.from_id, m.body, m.kind, m.created, u.name
      FROM group_messages m
      LEFT JOIN users u ON u.id=m.from_id
      WHERE ${filter}
      ORDER BY m.id DESC LIMIT 200
    `, [gid, me])).reverse();
  }

  await q(`
    UPDATE group_members
    SET last_read_id=(
      SELECT COALESCE(MAX(id),0)
      FROM group_messages WHERE group_id=$1
    )
    WHERE group_id=$1 AND user_id=$2
  `, [gid, me]);

  const rd = await q(`
    UPDATE notifications SET is_read=true
    WHERE user_id=$1 AND type='group' AND post_id=$2
    AND NOT is_read RETURNING id
  `, [me, gid]);

  if (rd.length) push(me);

  const now = Date.now(), typers = [];

  for (const [k, v] of gtyping) {
    if (now - v.t > 60000) {
      gtyping.delete(k);
      continue;
    }
    if (k.startsWith(gid + ':') &&
        k !== gid + ':' + me && now - v.t < 4000) {
      typers.push(v.name);
    }
  }

  const [{ last_id }] = await q(
    'SELECT COALESCE(MAX(id),0)::int AS last_id FROM group_messages WHERE group_id=$1',
    [gid]
  );
  res.json({ messages, typing: typers, last_id });
}));

app.post('/api/groups/:id/typing', auth, wrap(async (req, res) => {
  const gid = +req.params.id || 0;
  if (await isMember(gid, req.user.id)) gtyping.set(gid + ':' + req.user.id, { t: Date.now(), name: req.user.name });
  res.sendStatus(204);
}));

app.post('/api/groups/:id/messages', rateLimit({ windowMs: 60000, max: 40 }), auth, wrap(async (req, res) => {
  const gid = +req.params.id || 0, me = req.user.id, body = clean(req.body.body, 1000);
  if (!body) return res.status(400).json({ error: 'Write something first.' });
  if (!(await isMember(gid, me))) return res.status(403).json({ error: 'Not a member.' });
  await q('INSERT INTO group_messages(group_id, from_id, body) VALUES($1,$2,$3)', [gid, me, body]);
  const others = await q(`SELECT user_id FROM group_members WHERE group_id=$1 AND user_id<>$2
    AND NOT EXISTS(SELECT 1 FROM blocks WHERE (by_id=user_id AND target=$2) OR (by_id=$2 AND target=user_id))`, [gid, me]);
  others.forEach(r => notify(r.user_id, me, 'group', { post: gid, body: body.slice(0, 80) }));
  res.json({ ok: true });
}));

app.post('/api/groups/:id/members', auth, wrap(async (req, res) => {
  const gid = +req.params.id || 0, me = req.user.id, mem = await isMember(gid, me), ids = idList(req.body.members);
  if (!mem || mem.role !== 'admin') return res.status(403).json({ error: 'Only group admins can add people.' });
  if (!ids.length) return res.status(400).json({ error: 'Pick at least one person.' });
  const [{ n }] = await q('SELECT COUNT(*)::int AS n FROM group_members WHERE group_id=$1', [gid]);
  if (n + ids.length > 20) return res.status(400).json({ error: 'Groups can have up to 20 people.' });
  const ok = await q(eligibleSQL + ' AND u.id = ANY($2::int[]) AND u.id NOT IN (SELECT user_id FROM group_members WHERE group_id=$3)', [me, ids, gid]);
  if (!ok.length) return res.status(400).json({ error: 'You can only add people you follow or have matched with.' });
  await q(`INSERT INTO group_members(group_id, user_id) SELECT $1::int, x FROM unnest($2::int[]) x ON CONFLICT DO NOTHING`, [gid, ok.map(u => u.id)]);
  await sysMsg(gid, `${req.user.name} added ${ok.map(u => u.name).join(', ')}`);
  ok.forEach(u => notify(u.id, me, 'group_add', { post: gid }));
  res.json({ ok: true });
}));

app.delete('/api/groups/:id/members/:uid', auth, wrap(async (req, res) => {
  const gid = +req.params.id || 0, me = req.user.id, uid = +req.params.uid || 0, mem = await isMember(gid, me);
  if (!mem || (uid !== me && mem.role !== 'admin')) return res.status(403).json({ error: 'Not allowed.' });
  const target = await isMember(gid, uid);
  if (!target) return res.json({ ok: true });
  if (uid !== me && target.role === 'admin') return res.status(400).json({ error: 'You can\u2019t remove a group admin.' });
  const [u] = await q('SELECT name FROM users WHERE id=$1', [uid]);
  await q('DELETE FROM group_members WHERE group_id=$1 AND user_id=$2', [gid, uid]);
  const left = await q('SELECT user_id, role FROM group_members WHERE group_id=$1 ORDER BY joined, user_id', [gid]);
  if (!left.length) { await q('DELETE FROM group_chats WHERE id=$1', [gid]); return res.json({ ok: true, deleted: true }); }
  if (!left.some(r => r.role === 'admin')) await q(`UPDATE group_members SET role='admin' WHERE group_id=$1 AND user_id=$2`, [gid, left[0].user_id]);
  await sysMsg(gid, uid === me ? `${u.name} left` : `${req.user.name} removed ${u.name}`);
  res.json({ ok: true });
}));

app.post('/api/follow/:id', auth, wrap(async (req, res) => {
  const id = +req.params.id, me = req.user.id;
  if (!id || id === me) return res.status(400).json({ error: 'You can\u2019t follow yourself.' });
  const [t] = await q(`SELECT 1 AS ok FROM users u WHERE id=$2 AND status='active' AND NOT ${BLOCKED.replace(/\$2/g, 'u.id')}`, [me, id]);
  if (!t) return res.sendStatus(404);
  const ins = await q('INSERT INTO follows(follower_id,followee_id) VALUES($1,$2) ON CONFLICT DO NOTHING RETURNING 1', [me, id]);
  if (ins.length) notify(id, me, 'follow');
  res.json({ following: true });
}));

app.delete('/api/follow/:id', auth, wrap(async (req, res) => {
  await q('DELETE FROM follows WHERE follower_id=$1 AND followee_id=$2', [req.user.id, +req.params.id]);
  res.json({ following: false });
}));

app.get('/api/users/:id', auth, wrap(async (req, res) => {
  const [u] = await q(`SELECT ${PUB},
      (SELECT COUNT(*)::int FROM follows f JOIN users x ON x.id=f.follower_id AND x.status='active' WHERE f.followee_id=u.id) AS followers,
      (SELECT COUNT(*)::int FROM follows f JOIN users x ON x.id=f.followee_id AND x.status='active' WHERE f.follower_id=u.id) AS following,
      (SELECT COUNT(*)::int FROM posts p WHERE p.user_id=u.id AND NOT p.is_story) AS posts,
      EXISTS(SELECT 1 FROM follows WHERE follower_id=$1 AND followee_id=u.id) AS i_follow,
      EXISTS(SELECT 1 FROM follows WHERE follower_id=u.id AND followee_id=$1) AS follows_me,
      ${MATCH.replace(/\$2/g, 'u.id')} AS matched,
      (u.show_status AND u.last_seen > now() - interval '2 minutes') AS online, CASE WHEN u.show_status THEN u.last_seen END AS last_seen
    FROM users u WHERE id=$2 AND status='active' AND NOT ${BLOCKED.replace(/\$2/g, 'u.id')}`, [req.user.id, +req.params.id]);
  if (!u) return res.sendStatus(404);
  if (!u.matched || !req.user.show_status) { u.online = false; u.last_seen = null; }
  res.json(u);
}));

const followList = kind => wrap(async (req, res) => {
  const [a, b] = kind === 'followers' ? ['follower_id', 'followee_id'] : ['followee_id', 'follower_id'];
  res.json(await q(`SELECT u.id, u.name, u.course, date_part('year', age(u.dob))::int AS age, (u.photo IS NOT NULL) AS has_photo, u.photo_v,
      EXISTS(SELECT 1 FROM follows x WHERE x.follower_id=$1 AND x.followee_id=u.id) AS i_follow
    FROM follows f JOIN users u ON u.id=f.${a} AND u.status='active'
    WHERE f.${b}=$2 AND NOT ${BLOCKED.replace(/\$2/g, 'u.id')} ORDER BY f.created DESC LIMIT 100`, [req.user.id, +req.params.id]));
});
app.get('/api/users/:id/followers', auth, followList('followers'));
app.get('/api/users/:id/following', auth, followList('following'));

app.get('/api/users/:id/posts', auth, wrap(async (req, res) => res.json(await q(
  POSTQ + ' AND p.user_id=$3 ORDER BY p.id DESC LIMIT 30', [req.user.id, false, +req.params.id]))));

const streams = new Map();
const unreadCount = async id => (await q('SELECT COUNT(*)::int AS n FROM notifications WHERE user_id=$1 AND NOT is_read', [id]))[0].n;

async function push(user, nid) {
  const set = streams.get(user);
  if (!set || !set.size) return;
  const data = { unread: await unreadCount(user) };
  if (nid) data.latest = (await q(`SELECT n.id, n.type, n.body, n.cnt, n.post_id, n.actor_id, u.name AS actor, g.name AS group_name
    FROM notifications n JOIN users u ON u.id=n.actor_id
    LEFT JOIN group_chats g ON n.type IN ('group','group_add') AND g.id=n.post_id WHERE n.id=$1`, [nid]))[0];
  const msg = `data: ${JSON.stringify(data)}\n\n`;
  set.forEach(r => r.write(msg));
}

async function notify(user, actor, type, { post = null, body = '' } = {}) {
  if (!user || user === actor) return;
  try {
    let n;
    if (type === 'group')
      [n] = await q(`UPDATE notifications SET body=$3, actor_id=$2, cnt=cnt+1, created=now() WHERE user_id=$1 AND type='group' AND post_id=$4 AND NOT is_read RETURNING id`, [user, actor, body, post]);
    else if (type === 'message')
      [n] = await q(`UPDATE notifications SET body=$3, cnt=cnt+1, created=now() WHERE user_id=$1 AND actor_id=$2 AND type='message' AND NOT is_read RETURNING id`, [user, actor, body]);
    else if (type === 'like' || type === 'match' || type === 'follow' || type === 'reel_like')
      [n] = await q(`INSERT INTO notifications(user_id,actor_id,type,post_id,body) SELECT $1,$2,$3,$4,$5
        WHERE NOT EXISTS(SELECT 1 FROM notifications WHERE user_id=$1 AND actor_id=$2 AND type=$3 AND post_id IS NOT DISTINCT FROM $4)
        RETURNING id`, [user, actor, type, post, body]);
    if (!n && type !== 'like' && type !== 'match' && type !== 'follow' && type !== 'reel_like')
      [n] = await q('INSERT INTO notifications(user_id,actor_id,type,post_id,body) VALUES($1,$2,$3,$4,$5) RETURNING id', [user, actor, type, post, body]);
    if (n) await push(user, n.id);
  } catch (e) { console.error('notify failed', e.message); }
}

app.get('/api/notifications/stream', auth, (req, res) => {
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.flushHeaders();
  const id = req.user.id;
  if (!streams.has(id)) streams.set(id, new Set());
  streams.get(id).add(res);
  res.write('retry: 5000\n\n');
  const hb = setInterval(() => res.write(': hb\n\n'), 25000);
  req.on('close', () => {
    clearInterval(hb);
    const s = streams.get(id);
    if (s) { s.delete(res); if (!s.size) streams.delete(id); }
  });
});

app.get('/api/notifications/count', auth, wrap(async (req, res) => res.json({ unread: await unreadCount(req.user.id) })));

app.get('/api/notifications', auth, wrap(async (req, res) => {
  const items = await q(`SELECT n.id, n.type, n.body, n.cnt, n.post_id, n.actor_id, n.is_read, n.created, u.name AS actor,
      (u.photo IS NOT NULL) AS has_photo, u.photo_v, g.name AS group_name
    FROM notifications n JOIN users u ON u.id=n.actor_id
    LEFT JOIN group_chats g ON n.type IN ('group','group_add') AND g.id=n.post_id
    WHERE n.user_id=$1 AND NOT ${BLOCKED.replace(/\$2/g, 'n.actor_id')} ORDER BY n.created DESC LIMIT 40`, [req.user.id]);
  res.json({ items, unread: await unreadCount(req.user.id) });
}));

app.post('/api/notifications/read-all', auth, wrap(async (req, res) => {
  await q('UPDATE notifications SET is_read=true WHERE user_id=$1 AND NOT is_read', [req.user.id]);
  await push(req.user.id); res.json({ ok: true });
}));

app.post('/api/notifications/:id/read', auth, wrap(async (req, res) => {
  await q('UPDATE notifications SET is_read=true WHERE id=$1 AND user_id=$2', [+req.params.id, req.user.id]);
  await push(req.user.id); res.json({ ok: true });
}));


const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SECRET_KEY = process.env.SUPABASE_SECRET_KEY;
const SUPABASE_BUCKET = process.env.SUPABASE_BUCKET || 'reels';

const supabase = SUPABASE_URL && SUPABASE_SECRET_KEY
  ? createClient(SUPABASE_URL, SUPABASE_SECRET_KEY)
  : null;

const REELS_ON = true;

const MAX_REEL_BYTES = 50 * 1024 * 1024;
const MAX_REEL_SECONDS = 60;

const VIDEO_TYPES = {
  'video/mp4': 'mp4',
  'video/quicktime': 'mov',
  'video/webm': 'webm'
};

const REEL_DIR = path.join(__dirname, 'uploads', 'reels');

const localPath = key =>
  path.join(REEL_DIR, path.basename(String(key).slice(6)));

const withUrls = async rows => Promise.all(
  rows.map(async r => ({
    ...r,
    url: String(r.s3_key).startsWith('local:')
      ? `/api/reels/${r.id}/video`
      : supabase
        ? supabase.storage.from(SUPABASE_BUCKET).getPublicUrl(r.s3_key).data.publicUrl
        : ''
  }))
);

const delObj = async key => {
  try {
    if (String(key).startsWith('local:')) {
      await fs.promises.unlink(localPath(key)).catch(() => {});
    } else if (supabase) {
      const { error } = await supabase.storage
        .from(SUPABASE_BUCKET)
        .remove([key]);

      if (error) console.error('Supabase delete:', error.message);
    }
  } catch (e) {
    console.error('Reel storage delete:', e.message);
  }
};

const REELQ = `SELECT r.id, r.user_id, r.caption, r.created, r.s3_key, r.duration, r.shares, u.name,
  (u.photo IS NOT NULL) AS has_photo, u.photo_v, (r.user_id=$1) AS mine,
  (SELECT COUNT(*)::int FROM reel_likes l WHERE l.reel_id=r.id) AS likes,
  EXISTS(SELECT 1 FROM reel_likes l WHERE l.reel_id=r.id AND l.user_id=$1) AS liked,
  (SELECT COUNT(*)::int FROM reel_comments c WHERE c.reel_id=r.id) AS comments
  FROM reels r JOIN users u ON u.id=r.user_id AND u.status='active'
  WHERE r.status='ready'
  AND NOT EXISTS(SELECT 1 FROM blocks WHERE (by_id=$1 AND target=r.user_id) OR (by_id=r.user_id AND target=$1))
  AND NOT EXISTS(SELECT 1 FROM reel_reports x WHERE x.reel_id=r.id AND x.by_id=$1)`;
const reelRow = (me, id) => q(REELQ + ' AND r.id=$2', [me, id]).then(r => r[0]);


app.get('/api/reels', auth, wrap(async (req, res) => {
  if (!REELS_ON) return res.json({ enabled: false, items: [] });
  res.json({ enabled: true, items: await withUrls(await q(REELQ + ' ORDER BY r.id DESC LIMIT 20', [req.user.id])) });
}));


app.post('/api/reels/upload-url',
  rateLimit({ windowMs: 60 * 60 * 1000, max: 10 }),
  auth,
  wrap(async (req, res) => {
    if (!supabase)
      return res.status(503).json({ error: 'Video storage is not configured.' });

    const type = String(req.body.type || '');
    const size = +req.body.size;
    const dur = +req.body.duration;
    const ext = VIDEO_TYPES[type];

    if (!ext)
      return res.status(400).json({ error: 'Use an MP4, MOV or WebM video.' });

    if (!(size > 0) || size > MAX_REEL_BYTES)
      return res.status(400).json({ error: 'Videos can be up to 50 MB.' });

    if (!(dur > 0) || dur > MAX_REEL_SECONDS + 1)
      return res.status(400).json({ error: 'Reels can be up to 60 seconds.' });

    const filename = require('crypto').randomUUID() + '.' + ext;
    const key = `reels/${req.user.id}/${filename}`;

    const [r] = await q(
      `INSERT INTO reels(user_id,caption,s3_key,mime,size,duration)
       VALUES($1,$2,$3,$4,$5,$6) RETURNING id`,
      [req.user.id, clean(req.body.caption, 300), key, type, Math.round(size), dur]
    );

    res.json({
      id: r.id,
      url: `/api/reels/supabase-upload/${r.id}`
    });
  })
);

app.put('/api/reels/supabase-upload/:id',
  auth,
  express.raw({ type: Object.keys(VIDEO_TYPES), limit: MAX_REEL_BYTES }),
  wrap(async (req, res) => {
    if (!supabase)
      return res.status(503).json({ error: 'Video storage is not configured.' });

    const id = +req.params.id || 0;

    const [r] = await q(
      `SELECT * FROM reels
       WHERE id=$1 AND user_id=$2 AND status='pending'`,
      [id, req.user.id]
    );

    if (!r || String(r.s3_key).startsWith('local:'))
      return res.sendStatus(404);

    const file = req.body;
    const type = req.get('Content-Type');

    if (!Buffer.isBuffer(file) ||
        type !== r.mime ||
        file.length !== Number(r.size) ||
        file.length > MAX_REEL_BYTES) {
      return res.status(400).json({ error: 'Invalid video upload.' });
    }

    const { error } = await supabase.storage
      .from(SUPABASE_BUCKET)
      .upload(r.s3_key, file, {
        contentType: r.mime,
        cacheControl: '3600',
        upsert: false
      });

    if (error) {
      console.error('Supabase upload:', error.message);
      return res.status(500).json({ error: 'Video upload failed.' });
    }

    res.json({ ok: true });
  })
);

app.put('/api/reels/local-upload/:id',
  auth,
  express.raw({ type: Object.keys(VIDEO_TYPES), limit: MAX_REEL_BYTES }),
  wrap(async (req, res) => {
    const id = +req.params.id || 0;

    const [r] = await q(
      `SELECT * FROM reels
       WHERE id=$1 AND user_id=$2 AND status='pending'`,
      [id, req.user.id]
    );

    if (!r || !String(r.s3_key).startsWith('local:'))
      return res.sendStatus(404);

    const file = req.body;
    const type = req.get('Content-Type');

    if (!Buffer.isBuffer(file) || type !== r.mime ||
        file.length !== Number(r.size) ||
        file.length > MAX_REEL_BYTES) {
      return res.status(400).json({ error: 'Invalid video upload.' });
    }

    await fs.promises.mkdir(REEL_DIR, { recursive: true });
    await fs.promises.writeFile(localPath(r.s3_key), file);

    res.json({ ok: true });
  })
);

app.post('/api/reels/:id/complete', auth, wrap(async (req, res) => {
  const id = +req.params.id || 0;

  const [r] = await q(
    `SELECT * FROM reels
     WHERE id=$1 AND user_id=$2 AND status='pending'`,
    [id, req.user.id]
  );

  if (!r) return res.sendStatus(404);

  let ok = false;

  
  try {
    if (String(r.s3_key).startsWith('local:')) {
      const stat = await fs.promises.stat(localPath(r.s3_key));

      ok = stat.isFile() &&
        stat.size > 0 &&
        stat.size === Number(r.size) &&
        stat.size <= MAX_REEL_BYTES &&
        !!VIDEO_TYPES[r.mime];
    } else if (supabase) {
      const parts = r.s3_key.split('/');
      const filename = parts.pop();
      const folder = parts.join('/');

      const { data, error } = await supabase.storage
        .from(SUPABASE_BUCKET)
        .list(folder, { search: filename });

      if (!error) {
        const file = data.find(x => x.name === filename);

        ok = !!file &&
          Number(file.metadata?.size) === Number(r.size) &&
          file.metadata?.mimetype === r.mime &&
          Number(file.metadata?.size) <= MAX_REEL_BYTES &&
          !!VIDEO_TYPES[r.mime];
      }
    }
  } catch (e) {
    console.error('Reel verification:', e.message);
  }


  if (!ok) {
    await q('DELETE FROM reels WHERE id=$1', [id]);
    delObj(r.s3_key);

    return res.status(400).json({
      error: 'The upload didn’t go through, or the file is too large. Try again.'
    });
  }

  await q(`UPDATE reels SET status='ready' WHERE id=$1`, [id]);

  res.json({ id });
}));
app.get('/api/reels/:id/video', auth, wrap(async (req, res) => {
  const r = await reelRow(req.user.id, +req.params.id || 0);

  if (!r || !String(r.s3_key).startsWith('local:'))
    return res.sendStatus(404);

  const file = localPath(r.s3_key);

  let stat;

  try {
    stat = await fs.promises.stat(file);
  } catch {
    return res.sendStatus(404);
  }

  const size = stat.size;
  const range = req.headers.range;

  res.set({
    'Content-Type': r.mime,
    'Accept-Ranges': 'bytes',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, max-age=3600'
  });

  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);

    if (!match)
      return res.status(416).set('Content-Range', `bytes */${size}`).end();

    let start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
    let end = match[2] && match[1] ? Number(match[2]) : size - 1;

    if (start > end || start >= size)
      return res.status(416).set('Content-Range', `bytes */${size}`).end();

    end = Math.min(end, size - 1);

    res.status(206).set({
      'Content-Range': `bytes ${start}-${end}/${size}`,
      'Content-Length': end - start + 1
    });

    return fs.createReadStream(file, { start, end }).pipe(res);
  }

  res.set('Content-Length', size);
  fs.createReadStream(file).pipe(res);
}));

app.get('/api/reels/:id', auth, wrap(async (req, res) => {
  if (!REELS_ON) return res.sendStatus(404);
  const r = await reelRow(req.user.id, +req.params.id || 0);
  if (!r) return res.sendStatus(404);
  res.json((await withUrls([r]))[0]);
}));

app.post('/api/reels/:id/like', auth, wrap(async (req, res) => {
  const id = +req.params.id || 0, me = req.user.id, r = await reelRow(me, id);
  if (!r) return res.sendStatus(404);
  const d = await q('DELETE FROM reel_likes WHERE reel_id=$1 AND user_id=$2 RETURNING 1', [id, me]);
  if (!d.length) { await q('INSERT INTO reel_likes VALUES($1,$2)', [id, me]); notify(r.user_id, me, 'reel_like', { post: id }); }
  res.json({ liked: !d.length });
}));

app.post('/api/reels/:id/share', auth, wrap(async (req, res) => {
  const id = +req.params.id || 0;
  if (!(await reelRow(req.user.id, id))) return res.sendStatus(404);
  const [r] = await q('UPDATE reels SET shares=shares+1 WHERE id=$1 RETURNING shares', [id]);
  res.json({ shares: r.shares });
}));

app.get('/api/reels/:id/comments', auth, wrap(async (req, res) => {
  const id = +req.params.id || 0;
  if (!(await reelRow(req.user.id, id))) return res.sendStatus(404);
  res.json(await q(`SELECT c.id, c.user_id, c.body, c.created, u.name, (u.photo IS NOT NULL) AS has_photo, u.photo_v,
      (c.user_id=$1 OR r.user_id=$1) AS can_delete
    FROM reel_comments c JOIN users u ON u.id=c.user_id AND u.status='active' JOIN reels r ON r.id=c.reel_id
    WHERE c.reel_id=$2 AND NOT EXISTS(SELECT 1 FROM blocks WHERE (by_id=$1 AND target=c.user_id) OR (by_id=c.user_id AND target=$1))
    ORDER BY c.id LIMIT 200`, [req.user.id, id]));
}));

app.post('/api/reels/:id/comments', rateLimit({ windowMs: 60000, max: 20 }), auth, wrap(async (req, res) => {
  const id = +req.params.id || 0, body = clean(req.body.body, 300);
  if (!body) return res.status(400).json({ error: 'Write a comment first.' });
  const r = await reelRow(req.user.id, id);
  if (!r) return res.sendStatus(404);
  await q('INSERT INTO reel_comments(reel_id,user_id,body) VALUES($1,$2,$3)', [id, req.user.id, body]);
  notify(r.user_id, req.user.id, 'reel_comment', { post: id, body: body.slice(0, 80) });
  res.json({ ok: true });
}));

app.delete('/api/reel-comments/:id', auth, wrap(async (req, res) => {
  await q('DELETE FROM reel_comments c USING reels r WHERE c.id=$1 AND r.id=c.reel_id AND (c.user_id=$2 OR r.user_id=$2)', [+req.params.id || 0, req.user.id]);
  res.json({ ok: true });
}));

app.delete('/api/reels/:id', auth, wrap(async (req, res) => {
  const [r] = await q('DELETE FROM reels WHERE id=$1 AND user_id=$2 RETURNING s3_key', [+req.params.id || 0, req.user.id]);
  if (r) delObj(r.s3_key);
  res.json({ ok: true });
}));

app.post('/api/reels/:id/report', auth, wrap(async (req, res) => {
  const id = +req.params.id || 0;
  if (!(await reelRow(req.user.id, id))) return res.sendStatus(404);
  await q('INSERT INTO reel_reports(reel_id,by_id,reason) VALUES($1,$2,$3) ON CONFLICT DO NOTHING', [id, req.user.id, clean(req.body.reason, 300)]);
  res.json({ ok: true });
}));

app.get('/api/search', rateLimit({ windowMs: 60000, max: 60 }), auth, wrap(async (req, res) => {
  const term = clean(req.query.q, 60), type = req.query.type, me = req.user.id;
  if (term.length < 2) return res.json({ students: [], posts: [] });
  const like = '%' + term.replace(/[\\%_]/g, '\\$&') + '%';
  const students = type === 'posts' ? [] : await q(`SELECT ${PUB},
      EXISTS(SELECT 1 FROM swipes s WHERE s.from_id=$1 AND s.to_id=u.id AND s.liked) AS liked,
      EXISTS(SELECT 1 FROM follows f WHERE f.follower_id=$1 AND f.followee_id=u.id) AS i_follow,
      EXISTS(SELECT 1 FROM follows f WHERE f.follower_id=u.id AND f.followee_id=$1) AS follows_me,
      ${MATCH.replace(/\$2/g, 'u.id')} AS matched
    FROM users u WHERE status='active' AND id<>$1 AND gender<>'' AND (name ILIKE $2 ESCAPE '\\' OR course ILIKE $2 ESCAPE '\\' OR EXISTS(SELECT 1 FROM unnest(interests) t WHERE t ILIKE $2 ESCAPE '\\'))
    AND NOT ${BLOCKED.replace(/\$2/g, 'u.id')} ORDER BY name LIMIT 20`, [me, like]);
  const posts = type === 'students' ? [] : await q(POSTQ + ` AND p.caption ILIKE $3 ESCAPE '\\' ORDER BY p.id DESC LIMIT 20`, [me, false, like]);
  res.json({ students, posts });
}));

const admin = [auth, (req, res, next) => (req.user.is_admin ? next() : res.sendStatus(403))];
const logAct = (adminId, action, user, post, note = '') =>
  q('INSERT INTO admin_log(admin_id,action,target_user,target_post,note) VALUES($1,$2,$3,$4,$5)', [adminId, action, user, post, note]);

app.get('/api/admin/stats', ...admin, wrap(async (req, res) => {
  const [s] = await q(`SELECT
    (SELECT COUNT(*)::int FROM users) AS users,
    (SELECT COUNT(*)::int FROM users WHERE created > now() - interval '7 days') AS new_users,
    (SELECT COUNT(*)::int FROM users WHERE last_seen > now() - interval '24 hours') AS active_today,
    (SELECT COUNT(*)::int FROM users WHERE status='suspended') AS suspended,
    (SELECT COUNT(*)::int FROM users WHERE status='banned') AS banned,
    (SELECT COUNT(*)::int FROM posts WHERE NOT is_story) AS posts,
    (SELECT COUNT(*)::int FROM posts WHERE is_story AND created > now() - interval '24 hours') AS stories,
    (SELECT COUNT(*)::int FROM comments) AS comments,
    (SELECT COUNT(*)::int FROM messages) AS messages,
    (SELECT COUNT(*)::int FROM swipes a JOIN swipes b ON a.from_id=b.to_id AND a.to_id=b.from_id
      WHERE a.liked AND b.liked AND a.from_id<a.to_id) AS matches,
    (SELECT COUNT(*)::int FROM blocks WHERE reason<>'' AND NOT resolved) + (SELECT COUNT(*)::int FROM post_reports WHERE NOT resolved) AS open_reports`);
  res.json(s);
}));

app.get('/api/admin/users', ...admin, wrap(async (req, res) => {
  res.json(await q(`SELECT u.id, u.name, u.email, u.status, u.suspended_until, u.is_admin, u.created, u.last_seen,
      (SELECT COUNT(*)::int FROM blocks b WHERE b.target=u.id AND b.reason<>'')
      + (SELECT COUNT(*)::int FROM post_reports r JOIN posts p ON p.id=r.post_id WHERE p.user_id=u.id) AS reports
    FROM users u WHERE $1='' OR u.name ILIKE '%'||$1||'%' OR u.email ILIKE '%'||$1||'%' ORDER BY u.created DESC LIMIT 50`,
    [clean(req.query.search, 60)]));
}));

app.post('/api/admin/users/:id/status', ...admin, wrap(async (req, res) => {
  const id = +req.params.id, st = req.body.status, days = Math.min(365, Math.max(1, +req.body.days || 7));
  if (!['active', 'suspended', 'banned'].includes(st)) return res.status(400).json({ error: 'Invalid status.' });
  const [t] = await q('SELECT is_admin FROM users WHERE id=$1', [id]);
  if (!t) return res.sendStatus(404);
  if (t.is_admin || id === req.user.id) return res.status(400).json({ error: 'You can\u2019t change an admin account.' });
  await q(`UPDATE users SET status=$1, suspended_until = CASE WHEN $1='suspended' THEN now() + ($2 || ' days')::interval ELSE NULL END WHERE id=$3`,
    [st, String(days), id]);
  if (st !== 'active') (streams.get(id) || []).forEach(r => r.end());
  await logAct(req.user.id, st === 'active' ? 'restore' : st === 'banned' ? 'ban' : 'suspend', id, null, st === 'suspended' ? days + ' days' : '');
  res.json({ ok: true });
}));

app.get('/api/admin/reports', ...admin, wrap(async (req, res) => {
  const users = await q(`SELECT b.by_id, b.target AS target_id, b.reason, b.created, ru.name AS reporter, tu.name AS target_name, tu.status AS target_status
    FROM blocks b JOIN users ru ON ru.id=b.by_id JOIN users tu ON tu.id=b.target
    WHERE b.reason<>'' AND NOT b.resolved ORDER BY b.created DESC LIMIT 100`);
  const posts = await q(`SELECT r.post_id, r.by_id, r.reason, r.created, ru.name AS reporter, p.caption, (p.image IS NOT NULL) AS has_image,
      p.is_story, p.user_id AS author_id, au.name AS author_name, au.status AS author_status
    FROM post_reports r JOIN posts p ON p.id=r.post_id JOIN users ru ON ru.id=r.by_id JOIN users au ON au.id=p.user_id
    WHERE NOT r.resolved ORDER BY r.created DESC LIMIT 100`);
  res.json({ users, posts });
}));

app.post('/api/admin/reports/user', ...admin, wrap(async (req, res) => {
  await q('UPDATE blocks SET resolved=true WHERE by_id=$1 AND target=$2', [+req.body.by_id, +req.body.target]);
  await logAct(req.user.id, 'dismiss_user_report', +req.body.target, null); res.json({ ok: true });
}));

app.post('/api/admin/reports/post/:id/dismiss', ...admin, wrap(async (req, res) => {
  await q('UPDATE post_reports SET resolved=true WHERE post_id=$1', [+req.params.id]);
  await logAct(req.user.id, 'dismiss_post_report', null, +req.params.id); res.json({ ok: true });
}));

app.get('/api/admin/posts', ...admin, wrap(async (req, res) => res.json(await q(
  `SELECT p.id, p.user_id, p.caption, p.created, p.is_story, (p.image IS NOT NULL) AS has_image, u.name
   FROM posts p JOIN users u ON u.id=p.user_id ORDER BY p.id DESC LIMIT 40`))));

app.delete('/api/admin/posts/:id', ...admin, wrap(async (req, res) => {
  const [p] = await q('DELETE FROM posts WHERE id=$1 RETURNING user_id', [+req.params.id]);
  if (p) await logAct(req.user.id, 'remove_post', p.user_id, +req.params.id);
  res.json({ ok: true });
}));

app.get('/api/admin/post-image/:id', ...admin, wrap(async (req, res) => {
  const [p] = await q('SELECT image FROM posts WHERE id=$1 AND image IS NOT NULL', [+req.params.id]);
  if (!p) return res.sendStatus(404);
  res.set({ 'Content-Type': 'image/jpeg', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, max-age=3600' });
  res.send(p.image);
}));

app.get('/api/admin/reels', ...admin, wrap(async (req, res) => {
  if (!REELS_ON) return res.json([]);
  const rows = await q(`SELECT r.id, r.user_id, r.caption, r.created, r.s3_key, u.name, u.status AS author_status,
      COUNT(x.by_id)::int AS reports, string_agg(NULLIF(x.reason, ''), ' | ') AS reasons
    FROM reels r JOIN users u ON u.id=r.user_id JOIN reel_reports x ON x.reel_id=r.id AND NOT x.resolved
    WHERE r.status='ready' GROUP BY r.id, u.name, u.status ORDER BY MAX(x.created) DESC LIMIT 50`);
  res.json(await withUrls(rows));
}));

app.delete('/api/admin/reels/:id', ...admin, wrap(async (req, res) => {
  const [r] = await q('DELETE FROM reels WHERE id=$1 RETURNING s3_key, user_id', [+req.params.id || 0]);
  if (r) { delObj(r.s3_key); await logAct(req.user.id, 'remove_reel', r.user_id, null, 'reel ' + req.params.id); }
  res.json({ ok: true });
}));

app.post('/api/admin/reels/:id/dismiss', ...admin, wrap(async (req, res) => {
  await q('UPDATE reel_reports SET resolved=true WHERE reel_id=$1', [+req.params.id || 0]);
  await logAct(req.user.id, 'dismiss_reel_report', null, null, 'reel ' + req.params.id); res.json({ ok: true });
}));

const purge = () => {
  q(`DELETE FROM posts WHERE is_story AND created < now() - interval '24 hours'`).catch(console.error);
  q(`DELETE FROM notifications WHERE created < now() - interval '30 days'`).catch(console.error);
  q(`DELETE FROM reels WHERE status='pending' AND created < now() - interval '1 hour' RETURNING s3_key`)
    .then(rs => rs.forEach(r => delObj(r.s3_key))).catch(console.error);
};

app.post('/api/photo', auth, express.raw({ type: 'image/jpeg', limit: '600kb' }), wrap(async (req, res) => {
  const b = req.body;
  if (!Buffer.isBuffer(b) || b.length < 100 || b[0] !== 0xFF || b[1] !== 0xD8 || b[2] !== 0xFF)
    return res.status(400).json({ error: 'Upload a JPG or PNG photo.' });
  await q('UPDATE users SET photo=$1, photo_v=photo_v+1 WHERE id=$2', [b, req.user.id]);
  res.json({ ok: true });
}));

app.delete('/api/photo', auth, wrap(async (req, res) => {
  await q('UPDATE users SET photo=NULL, photo_v=photo_v+1 WHERE id=$1', [req.user.id]);
  res.json({ ok: true });
}));

app.get('/api/photo/:id', auth, wrap(async (req, res) => {
  const [p] = await q(`SELECT photo FROM users WHERE id=$2 AND photo IS NOT NULL AND ($2=$1 OR NOT ${BLOCKED})`,
    [req.user.id, +req.params.id]);
  if (!p) return res.sendStatus(404);
  res.set({ 'Content-Type': 'image/jpeg', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, max-age=86400' });
  res.send(p.photo);
}));

app.use((err, req, res, next) => res.status(err.status || 500)
  .json({ error: err.status === 413 ? 'That photo is too large.' : 'Something went wrong.' }));

pool.query(SCHEMA)
  .then(() => { purge(); setInterval(purge, 36e5); app.listen(PORT, () => console.log(`Spark running on http://localhost:${PORT}`)); })
  .catch(e => { console.error('Database connection failed. Check DATABASE_URL.\n', e.message); process.exit(1); });
// Working on the Chats feature