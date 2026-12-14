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

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users(
  id SERIAL PRIMARY KEY, email TEXT UNIQUE NOT NULL, pass TEXT NOT NULL, name TEXT NOT NULL, dob DATE NOT NULL,
  gender TEXT NOT NULL DEFAULT '', looking_for TEXT NOT NULL DEFAULT 'any',
  course TEXT NOT NULL DEFAULT '', bio TEXT NOT NULL DEFAULT '', created TIMESTAMPTZ DEFAULT now());
CREATE TABLE IF NOT EXISTS swipes(from_id INT, to_id INT, liked BOOLEAN, PRIMARY KEY(from_id, to_id));
CREATE TABLE IF NOT EXISTS messages(id SERIAL PRIMARY KEY, from_id INT, to_id INT, body TEXT, created TIMESTAMPTZ DEFAULT now());
CREATE TABLE IF NOT EXISTS blocks(by_id INT, target INT, reason TEXT DEFAULT '', created TIMESTAMPTZ DEFAULT now(), PRIMARY KEY(by_id, target));`;

const PUB = `id, name, gender, course, bio, date_part('year', age(dob))::int AS age`;
const wrap = fn => (req, res) => fn(req, res).catch(e => { console.error(e); res.status(500).json({ error: 'Something went wrong.' }); });
const app = express();
app.use(express.json({ limit: '20kb' }));
app.use(cookieParser());
app.use(express.static('public'));

async function auth(req, res, next) {
  try {
    const { id } = jwt.verify(req.cookies.t, SECRET);
    const [u] = await q(`SELECT *, ${PUB} FROM users WHERE id=$1`, [id]);
    if (!u) throw 0;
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
  const [u] = await q('SELECT id, pass FROM users WHERE email=$1', [clean(req.body.email, 120).toLowerCase()]);
  if (!u || !bcrypt.compareSync(req.body.password || '', u.pass)) return res.status(400).json({ error: 'Wrong email or password.' });
  setCookie(res, u.id); res.json({ ok: true });
}));

app.post('/api/logout', (req, res) => { res.clearCookie('t'); res.json({ ok: true }); });

app.get('/api/me', auth, (req, res) => {
  const { id, name, gender, course, bio, age, looking_for } = req.user; res.json({ id, name, gender, course, bio, age, looking_for });
});

app.put('/api/me', auth, wrap(async (req, res) => {
  const b = req.body;
  if (!['man', 'woman', 'nonbinary', ''].includes(b.gender) || !['man', 'woman', 'nonbinary', 'any'].includes(b.looking_for))
    return res.status(400).json({ error: 'Invalid choice.' });
  await q('UPDATE users SET name=$1, gender=$2, looking_for=$3, course=$4, bio=$5 WHERE id=$6',
    [clean(b.name, 40) || req.user.name, b.gender, b.looking_for, clean(b.course, 80), clean(b.bio, 300), req.user.id]);
  res.json({ ok: true });
}));

app.get('/api/discover', auth, wrap(async (req, res) => {
  const me = req.user;
  res.json(await q(`SELECT ${PUB} FROM users u WHERE id<>$1 AND gender<>''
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
  res.json({ match: m.m });
}));

app.get('/api/matches', auth, wrap(async (req, res) => {
  res.json(await q(`SELECT u.id, u.name, u.course, date_part('year', age(u.dob))::int AS age
    FROM swipes a JOIN swipes b ON a.from_id=b.to_id AND a.to_id=b.from_id JOIN users u ON u.id=a.to_id
    WHERE a.from_id=$1 AND a.liked AND b.liked
    AND NOT ${BLOCKED.replace(/\$2/g, 'u.id')} ORDER BY u.name`, [req.user.id]));
}));

app.get('/api/chats', auth, wrap(async (req, res) => {
  res.json(await q(`SELECT u.id, u.name, m.body AS last, m.created, (m.from_id=$1) AS mine
    FROM swipes a JOIN swipes b ON a.from_id=b.to_id AND a.to_id=b.from_id JOIN users u ON u.id=a.to_id
    LEFT JOIN LATERAL (SELECT body, created, from_id FROM messages
      WHERE (from_id=$1 AND to_id=u.id) OR (from_id=u.id AND to_id=$1) ORDER BY id DESC LIMIT 1) m ON true
    WHERE a.from_id=$1 AND a.liked AND b.liked AND NOT ${BLOCKED.replace(/\$2/g, 'u.id')}
    ORDER BY m.created DESC NULLS LAST, u.name`, [req.user.id]));
}));

const canChat = async (me, o) => o && (await q(`SELECT ${MATCH} AND NOT ${BLOCKED} AS ok`, [me, o]))[0].ok;

app.get('/api/messages/:id', auth, wrap(async (req, res) => {
  const o = +req.params.id, me = req.user.id;
  if (!(await canChat(me, o))) return res.status(403).json({ error: 'Not allowed.' });
  res.json((await q(`SELECT id, from_id, body FROM messages WHERE (from_id=$1 AND to_id=$2) OR (from_id=$2 AND to_id=$1)
    ORDER BY id DESC LIMIT 200`, [me, o])).reverse());
}));

app.post('/api/messages/:id', rateLimit({ windowMs: 60000, max: 40 }), auth, wrap(async (req, res) => {
  const o = +req.params.id, me = req.user.id, body = clean(req.body.body, 1000);
  if (!(await canChat(me, o))) return res.status(403).json({ error: 'Not allowed.' });
  if (!body) return res.status(400).json({ error: 'Write something first.' });
  await q('INSERT INTO messages(from_id,to_id,body) VALUES($1,$2,$3)', [me, o, body]);
  res.json({ ok: true });
}));

app.post('/api/block', auth, wrap(async (req, res) => {
  await q('INSERT INTO blocks(by_id,target,reason) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',
    [req.user.id, +req.body.target, clean(req.body.reason, 300)]);
  res.json({ ok: true });
}));

pool.query(SCHEMA)
  .then(() => app.listen(PORT, () => console.log(`Spark running on http://localhost:${PORT}`)))
  .catch(e => { console.error('Database connection failed. Check DATABASE_URL.\n', e.message); process.exit(1); });
// Working on the Chats feature