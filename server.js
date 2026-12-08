import express from 'express';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  S3Client, CreateMultipartUploadCommand, UploadPartCommand, ListPartsCommand,
  CompleteMultipartUploadCommand, AbortMultipartUploadCommand, HeadBucketCommand, PutBucketCorsCommand, ListObjectsV2Command, GetObjectCommand, PutObjectCommand, HeadObjectCommand, DeleteObjectCommand,
} from '@aws-sdk/client-s3';
import fs from 'node:fs';
import { BRAND_NAME, TAB_LABEL, CANONICAL_URL } from './brand.js';
import { search as searchMusic, byId as musicById, coverSvg } from './music.js';
import { ask as askAI, askClip } from './ai.js';
import { transcode, FILTERS } from './transcode.js';
import * as aud from './audio.js';
import { extractArchive, pieceSize, ARCHIVE_EXTS } from './extract.js';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { firstRefusal, refuseTitle, refuseUsername } from './moderate.js';
import * as db from './db.js';
import { dbConfigured, migrate, getDefaultUserId, feed as dbFeed, clipById, upsertClip, knownKeys } from './db.js';

// One build id per deployment: injected in the HTML and in asset URLs (?v=) so a new deploy is never mixed with an old cache.
const BUILD_ID = (process.env.RAILWAY_GIT_COMMIT_SHA || process.env.RAILWAY_DEPLOYMENT_ID || String(Date.now())).slice(0, 12);
// Public CDN base for R2 (r2.dev or a custom domain). Objects are immutable, so browsers/CDN cache them for a year.
const CDN = (process.env.R2_PUBLIC_URL || '').trim().replace(/\/+$/, '');
const IMMUTABLE = 'public, max-age=31536000, immutable';
const POSTER_EXT = 'jpg';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const nm = (p) => path.join(__dirname, 'node_modules', p);
const { R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY } = process.env;
// Tolerate misconfigured vars: bucket must be a bare name, endpoint a bare origin.
const rawBucket = (process.env.R2_BUCKET_NAME || process.env.R2_BUCKET || '').trim();
let R2_ENDPOINT = (process.env.R2_ENDPOINT || '').trim();
let R2_BUCKET = rawBucket;
if (/[/:]/.test(rawBucket)) {
  let name = '';
  try {
    const u = new URL(/^https?:\/\//i.test(rawBucket) ? rawBucket : `https://${rawBucket}`);
    name = u.pathname.split('/').filter(Boolean)[0] || '';
    if (!R2_ENDPOINT && /^https?:\/\//i.test(rawBucket)) R2_ENDPOINT = u.origin;
  } catch { name = rawBucket.split('/').filter(Boolean).pop() || ''; }
  console.warn(`[r2] R2_BUCKET_NAME contained a URL or '/': using bucket "${name || '(none)'}". Set it to the bucket name only (e.g. arena-clips).`);
  R2_BUCKET = name;
}
if (/^https?:\/\//i.test(R2_ENDPOINT)) {
  try { const o = new URL(R2_ENDPOINT); if (o.pathname !== '/' ) { console.warn('[r2] R2_ENDPOINT had a path; using origin only.'); R2_ENDPOINT = o.origin; } } catch {}
}
const endpoint = R2_ENDPOINT || (R2_ACCOUNT_ID ? `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com` : '');
const configured = !!(endpoint && R2_ACCESS_KEY_ID && R2_SECRET_ACCESS_KEY && R2_BUCKET);
const s3 = configured && new S3Client({
  region: 'auto', endpoint, forcePathStyle: !!R2_ENDPOINT,
  credentials: { accessKeyId: R2_ACCESS_KEY_ID, secretAccessKey: R2_SECRET_ACCESS_KEY },
});

const R2_MAX = 5 * 1024 ** 4;                // R2's own hard object limit (5 TiB). No app-level cap below it.
// Every common video / photo format is accepted at upload; ffmpeg converts it to MP4 afterwards (transcode.js). Nothing is refused for its technical type.
const TYPES = { mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', mkv: 'video/x-matroska', hevc: 'video/mp4', h265: 'video/mp4', m4v: 'video/mp4', '3gp': 'video/3gpp', avi: 'video/x-msvideo', ts: 'video/mp2t', mts: 'video/mp2t', mpg: 'video/mpeg', mpeg: 'video/mpeg', wmv: 'video/x-ms-wmv', flv: 'video/x-flv', ogv: 'video/ogg',
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', heic: 'image/heic', heif: 'image/heif', webp: 'image/webp', gif: 'image/gif', avif: 'image/avif', bmp: 'image/bmp' };
const keyOk = (k) => typeof k === 'string' && new RegExp(`^clips/[\\w.-]+\\.(${Object.keys(TYPES).join('|')})$`).test(k);
// uploader keys: a video (clips/) or an archive waiting to be unpacked (uploads/)
const upKeyOk = (k) => keyOk(k) || (typeof k === 'string' && new RegExp(`^uploads/[\\w.-]+\\.(${ARCHIVE_EXTS.join('|')})$`).test(k));
const idOf = (k) => k.slice(6, k.lastIndexOf('.'));
const metaKey = (k) => `meta/${idOf(k)}.json`;
const posterKey = (k) => `posters/${idOf(k)}.jpg`;

// Bucket health (cached) + best-effort CORS so browsers may PUT straight to R2.
let health = { at: 0, ok: false, error: 'not checked' };
async function checkBucket(force = false) {
  if (!configured) return { ok: false, error: 'R2 non configuré' };
  if (!force && Date.now() - health.at < 30000) return health;
  try { await s3.send(new HeadBucketCommand({ Bucket: R2_BUCKET })); health = { at: Date.now(), ok: true }; }
  catch (e) {
    const code = e.$metadata?.httpStatusCode;
    health = { at: Date.now(), ok: false, error: code === 404 ? `Bucket "${R2_BUCKET}" introuvable sur ${new URL(endpoint).host}: le compte (Account ID / R2_ENDPOINT) ou R2_BUCKET_NAME ne correspond pas aux clés R2` : code === 403 || code === 401 ? 'Clés R2 refusées (R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY)' : e.message };
  }
  return health;
}
async function ensureCors() {
  if (!configured) return;
  try {
    await s3.send(new PutBucketCorsCommand({ Bucket: R2_BUCKET, CORSConfiguration: { CORSRules: [{ AllowedOrigins: ['*'], AllowedMethods: ['GET', 'HEAD', 'PUT'], AllowedHeaders: ['*'], ExposeHeaders: ['ETag'], MaxAgeSeconds: 3600 }] } }));
    console.log('[r2] CORS set');
  } catch (e) { console.warn('[r2] could not set CORS (set it in Cloudflare: allow PUT/GET from your origin):', e.message); }
}
checkBucket(true).then((h) => { console.log(h.ok ? `[r2] bucket ${R2_BUCKET} OK` : `[r2] ${h.error}`); if (h.ok) ensureCors(); });

const wrap = (fn) => (req, res) => fn(req, res).catch((e) => { console.error(e); res.status(500).json({ error: e.message }); });

const app = express();
app.get('/health', (req, res) => { res.json({ ok: true }); });
app.set('trust proxy', true);
// One domain, one link: www -> apex, http -> https (301), before anything else.
app.use((req, res, next) => {
  if (req.path === '/health') return next();
  const host = String(req.headers.host || '').toLowerCase().split(':')[0];
  const proto = String(req.headers['x-forwarded-proto'] || 'https').split(',')[0];
  const isLocal = host === 'localhost' || host === '127.0.0.1' || host.endsWith('.railway.app') || host.endsWith('.up.railway.app');
  if (host.startsWith('www.') || (!isLocal && proto === 'http')) {
    return res.redirect(301, `https://${host.replace(/^www\./, '')}${req.originalUrl}`);
  }
  next();
});
app.use(express.json({ limit: '4mb' }));

// Music playlist + AI (work without R2)
app.get('/api/music', (req, res) => res.json({ tracks: searchMusic(String(req.query.q || '')) }));
app.get('/api/music/:id/cover.svg', (req, res) => { const t = musicById(req.params.id); if (!t) return res.sendStatus(404); res.type('image/svg+xml').set('cache-control', 'public,max-age=86400').send(coverSvg(t)); });
app.get('/api/music/:id/audio', wrap(async (req, res) => {
  const t = musicById(req.params.id); if (!t) return res.sendStatus(404);
  const r = await fetch(t.src); if (!r.ok) return res.sendStatus(502);
  res.type('audio/mpeg').set('cache-control', 'public,max-age=86400').send(Buffer.from(await r.arrayBuffer()));
}));
app.post('/api/ask', wrap(async (req, res) => res.json(await askClip(String(req.body.prompt || '').slice(0, 500), req.body.clip || {}))));
app.post('/api/ai', wrap(async (req, res) => res.json(await askAI(String(req.body.prompt || '').slice(0, 500), req.body.context || {}))));
// ---- Audio studio: sound effects, user sounds (upload / voice take / pasted link) ----
app.get('/api/sfx', (req, res) => res.json({ effects: aud.SFX.map((x) => ({ id: x.id, name: x.name, tags: x.tags, ref: 'fx:' + x.id, audio: `/api/sfx/${x.id}.mp3` })) }));
app.get('/api/sfx/:id.mp3', wrap(async (req, res) => { try { res.type('audio/mpeg').set('cache-control', 'public,max-age=86400').sendFile(await aud.sfxFile(req.params.id)); } catch (e) { res.sendStatus(e.status || 500); } }));
const audioUser = wrapMw2(async (req, res) => { if (!req.user) throw Object.assign(new Error('Connexion requise'), { status: 401 }); });
app.use('/api/audio', wrapMw(async (req) => { req.user = req.user || (dbConfigured ? await db.userBySession(sidOf(req)) : null); }));
app.get('/api/audio/up/:id', audioUser, (req, res) => { const f = aud.upFile(req.params.id, req.user.id); if (!f) return res.sendStatus(404); res.type('audio/mpeg').sendFile(f); });
app.post('/api/audio/upload', audioUser, wrap(async (req, res) => {
  try { res.json(await aud.saveUpload(req, req.user.id, String(req.query.name || 'Mon son').replace(/[^\p{L}\p{N} ._()-]/gu, '').slice(0, 60) || 'Mon son')); } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
}));
app.post('/api/audio/fetch', audioUser, wrap(async (req, res) => { try { res.json(await aud.saveFromUrl(req.body?.url, req.user.id)); } catch (e) { res.status(e.status || 500).json({ error: e.message }); } }));
const api = express.Router();
api.use(['/upload-url', '/poster-url', '/upload', '/upload-complete', '/extract', '/publish'], (req, res, next) => (req.user ? next() : res.status(401).json({ error: 'Connexion requise', code: 'auth' })));
api.use((req, res, next) => configured ? next()
  : res.status(503).json({ error: 'R2 non configuré: R2_ACCOUNT_ID (ou R2_ENDPOINT), R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET' }));

// Step 1: open the upload. Every file (any size) is a multipart upload of equal pieces; the browser sends the pieces straight to R2.
api.post('/upload-url', wrap(async (req, res) => {
  const size = Number(req.body.size);
  let ext = String(req.body.ext || 'mp4').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!TYPES[ext] && !ARCHIVE_EXTS.includes(ext)) ext = 'mp4';   // unknown extension: ffmpeg reads the real content, the name does not matter
  const isVideo = !!TYPES[ext];
  if (!Number.isSafeInteger(size) || size <= 0 || size > R2_MAX) return res.status(400).json({ error: 'taille invalide (limite technique de R2 : 5 TB)' });
  const h = await checkBucket();
  if (!h.ok) return res.status(503).json({ error: h.error });
  const key = `${isVideo ? 'clips' : 'uploads'}/${Date.now()}-${crypto.randomBytes(4).toString('hex')}.${ext}`;
  const ContentType = TYPES[ext] || 'application/octet-stream';
  const r = await s3.send(new CreateMultipartUploadCommand({ Bucket: R2_BUCKET, Key: key, ContentType, CacheControl: IMMUTABLE }));
  const partSize = pieceSize(size);
  res.json({ key, uploadId: r.UploadId, partSize, totalParts: Math.ceil(size / partSize) });
}));

// Poster (first-frame jpg) uploaded straight to R2 next to the clip.
api.post('/poster-url', wrap(async (req, res) => {
  if (!keyOk(req.body.key)) return res.status(400).json({ error: 'bad request' });
  const key = posterKey(req.body.key);
  const url = await getSignedUrl(s3, new PutObjectCommand({ Bucket: R2_BUCKET, Key: key, ContentType: 'image/jpeg', CacheControl: IMMUTABLE }), { expiresIn: 3600 });
  res.json({ key, url, contentType: 'image/jpeg', cacheControl: IMMUTABLE });
}));

api.post('/upload/part-url', wrap(async (req, res) => {
  const { key, uploadId, partNumber } = req.body;
  if (!upKeyOk(key) || !uploadId || !(partNumber >= 1 && partNumber <= 10000)) return res.status(400).json({ error: 'bad request' });
  const url = await getSignedUrl(s3, new UploadPartCommand({ Bucket: R2_BUCKET, Key: key, UploadId: uploadId, PartNumber: partNumber }), { expiresIn: 24 * 3600 });
  res.json({ url });
}));

async function listAllParts(key, uploadId) {
  const parts = []; let marker;
  for (;;) {
    const r = await s3.send(new ListPartsCommand({ Bucket: R2_BUCKET, Key: key, UploadId: uploadId, PartNumberMarker: marker }));
    parts.push(...(r.Parts || []).map((p) => ({ PartNumber: p.PartNumber, ETag: p.ETag, Size: p.Size })));
    if (!r.IsTruncated) return parts;
    marker = r.NextPartNumberMarker;
  }
}
const headSize = (key) => s3.send(new HeadObjectCommand({ Bucket: R2_BUCKET, Key: key })).then((h) => h.ContentLength).catch(() => null);

// Resume: R2 is the truth. Which pieces R2 already holds for this upload (or: the upload already finished).
api.get('/upload/parts', wrap(async (req, res) => {
  const { key, uploadId } = req.query;
  if (!upKeyOk(key) || !uploadId) return res.status(400).json({ error: 'bad request' });
  try { res.json({ parts: (await listAllParts(key, uploadId)).map((p) => ({ partNumber: p.PartNumber, size: p.Size })) }); }
  catch (e) {
    if (e.name !== 'NoSuchUpload') throw e;
    const size = await headSize(key);
    res.json(size ? { complete: true, size, parts: [] } : { gone: true, parts: [] });
  }
}));

// Last step: R2 glues the pieces into one object.
api.post(['/upload-complete', '/upload/complete'], wrap(async (req, res) => {
  const { key, uploadId, totalParts } = req.body;
  if (!upKeyOk(key) || !uploadId) return res.status(400).json({ error: 'bad request' });
  let parts;
  try { parts = await listAllParts(key, uploadId); }
  catch (e) { if (e.name !== 'NoSuchUpload') throw e; const size = await headSize(key); if (size) return res.json({ key, size }); return res.status(404).json({ error: 'envoi introuvable dans R2' }); }
  if (parts.length !== totalParts) return res.status(409).json({ error: `parties manquantes: ${parts.length}/${totalParts}` });
  await s3.send(new CompleteMultipartUploadCommand({
    Bucket: R2_BUCKET, Key: key, UploadId: uploadId,
    MultipartUpload: { Parts: parts.map(({ PartNumber, ETag }) => ({ PartNumber, ETag })) },
  }));
  res.json({ key, size: await headSize(key) });
}));

// Archives (zip, 7z, rar, tar, gz): unpacked in the background, one job at a time; the client polls the job.
const jobs = new Map(); let jobChain = Promise.resolve();
api.post('/extract', wrap(async (req, res) => {
  const { key } = req.body;
  if (!upKeyOk(key) || keyOk(key)) return res.status(400).json({ error: 'bad request' });
  const id = crypto.randomBytes(8).toString('hex');
  const job = { id, userId: req.user.id, step: 'queued', pct: 0 };
  jobs.set(id, job); setTimeout(() => jobs.delete(id), 6 * 3600 * 1000).unref();
  const run = () => extractArchive({ s3, bucket: R2_BUCKET, key, onProgress: (p) => Object.assign(job, p) })
    .then((clips) => Object.assign(job, { step: 'done', pct: 100, clips })).catch((e) => { console.error('[extract]', e.message); Object.assign(job, { step: 'error', error: e.message.slice(0, 200) }); });
  jobChain = jobChain.then(run);
  res.json({ id });
}));
api.get(['/extract/:id', '/publish/:id'], (req, res) => {
  const j = jobs.get(req.params.id);
  if (!j || j.userId !== req.user?.id) return res.status(404).json({ error: 'tâche introuvable (le serveur a redémarré ? réessayez)' });
  res.json(j);
});

// Clip URLs: CDN when R2_PUBLIC_URL is set, otherwise short-lived signed R2 URLs.
const mediaUrl = async (key, ver) => CDN ? `${CDN}/${key}${ver ? `?v=${ver}` : ''}` : getSignedUrl(s3, new GetObjectCommand({ Bucket: R2_BUCKET, Key: key }), { expiresIn: 3600 });
const ver = (row) => Math.floor(new Date(row.created_at).getTime() / 1000);
const present = async (row, vs = {}) => ({
  id: row.id, key: row.key,
  // the feed never serves the original: 720p, and a 360p fallback (legacy clips without renditions keep the original until backfilled)
  url: await mediaUrl(row.v720_key || row.key, ver(row)), url360: row.v360_key ? await mediaUrl(row.v360_key, ver(row)) : null,
  poster: row.poster_key ? await mediaUrl(row.poster_key, ver(row)) : null,
  privacy: row.privacy, title: row.title, description: row.description, comment: row.comment,
  music: row.music_name ? { id: row.music_id, name: row.music_name, artist: row.music_artist } : null,
  author: { handle: row.handle, name: row.display_name, avatar: row.avatar_key && configured ? await mediaUrl(row.avatar_key) : null },
  tags: row.tags ? row.tags.split(' ') : [],
  likes: row.likes, comments: row.comments, saves: row.saves, shares: row.shares, views: row.views, allowDownload: row.allow_download !== false, trimStart: row.trim_start, trimEnd: row.trim_end, accessories: row.accessories ? row.accessories.split(' ') : [], overlayText: row.overlay_text || '', filter: row.fx_filter || '', watermark: !!row.watermark, createdAt: row.created_at,
  viewer: { liked: !!vs.liked, saved: !!vs.saved, following: !!vs.following, requested: !!vs.requested, favorited: !!vs.favorited },
});
// ---- accounts: session cookie `sid` -> users row. Reads work anonymously; every write needs a login. ----
const SID = 'sid';
// the session token comes from the cookie, or from the x-sid header (the app keeps a copy in localStorage so a blocked cookie, e.g. in an embedded preview or Safari, never logs the user out)
const sidOf = (req) => { const h = req.headers['x-sid']; return (typeof h === 'string' && /^[a-f0-9]{64}$/.test(h) ? h : null) || (/(?:^|;\s*)sid=([a-f0-9]{64})/.exec(req.headers.cookie || '') || [])[1] || null; };
const secure = (req) => req.secure || req.headers['x-forwarded-proto'] === 'https';
const setSid = (req, res, token) => { res.locals.sid = token; res.cookie(SID, token, { maxAge: 365 * 864e5, httpOnly: true, sameSite: secure(req) ? 'none' : 'lax', secure: secure(req), path: '/' }); };
const presentUser = async (u) => u && ({ id: u.id, handle: u.handle, name: u.display_name, email: u.email, bio: u.bio, city: u.city, link: u.link, avatar: u.avatar_key && configured ? await mediaUrl(u.avatar_key) : null, settings: { notifications: u.notifications, private_profile: u.private_profile, allow_messages: u.allow_messages, language: u.language, prefs: u.prefs || {} } });
app.use('/api', (req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
app.use('/api', wrapMw(async (req) => {
  req.user = dbConfigured ? await db.userBySession(sidOf(req)) : null;
  const gid = (/(?:^|;\s*)gid=([a-f0-9]{32})/.exec(req.headers.cookie || '') || [])[1];
  req.guest = !req.user && gid && dbConfigured ? await db.guestByToken(gid) : null;
  req.viewer = req.user || req.guest;
}));
function wrapMw(fn) { return (req, res, next) => fn(req).then(() => next(), (e) => { console.error(e); res.status(500).json({ error: e.message }); }); }
// Like, save, comment, share and messages work for guests: a guest row is created on the first write.
const needViewer = wrapMw2(async (req, res) => {
  if (req.viewer) return;
  if (!dbConfigured) throw Object.assign(new Error('Base de données non configurée'), { status: 503 });
  const g = await db.createGuest(); req.guest = req.viewer = g.user;
  res.cookie('gid', g.token, { maxAge: 365 * 864e5, httpOnly: true, sameSite: 'lax', secure: secure(req), path: '/' });
});
function wrapMw2(fn) { return (req, res, next) => fn(req, res).then(() => next(), (e) => res.status(e.status || 500).json({ error: e.message })); }
const needUser = (req, res, next) => req.user ? next() : res.status(401).json({ error: 'Connexion requise', code: 'auth' });
const presentAll = async (req, rows) => {
  const vs = await db.viewerState(req.viewer?.id, rows.map((r) => r.id));
  return Promise.all(rows.map((r) => present(r, vs[r.id])));
};
const needDb = (req, res, next) => dbConfigured ? next() : res.status(503).json({ error: 'Base de données non configurée (DATABASE_URL)' });

// tiny in-memory throttle for login/signup (per IP, 20 tries / 10 min)
const tries = new Map();
const throttle = (req, res, next) => {
  const k = req.ip, now = Date.now(), t = (tries.get(k) || []).filter((x) => now - x < 600000);
  if (t.length >= 20) return res.status(429).json({ error: 'Trop de tentatives, réessayez dans quelques minutes' });
  t.push(now); tries.set(k, t); next();
};

const auth = express.Router();
auth.use(needDb);
auth.post('/signup', throttle, wrap(async (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase(), username = String(req.body?.username || '').trim().toLowerCase().replace(/\s+/g, '_'), name = String(req.body?.name || '').trim().replace(/\s+/g, ' '), password = String(req.body?.password || '');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) || email.length > 200) return res.status(400).json({ error: 'Adresse e-mail invalide', field: 'email' });
  if (!/^[a-z0-9_.]{3,24}$/.test(username)) return res.status(400).json({ error: 'Nom d’utilisateur : 3 à 24 caractères, avec des lettres minuscules, des chiffres, _ ou .', field: 'username' });
  if (req.body?.name !== undefined && (name.length < 3 || name.length > 40)) return res.status(400).json({ error: 'Nom complet : 3 à 40 caractères', field: 'name' });
  if (password.length < 8 || password.length > 200) return res.status(400).json({ error: 'Mot de passe : 8 caractères minimum', field: 'password' });
  const r = await db.signup({ email, username, name: name || username, password });
  if (r.error) return res.status(409).json({ error: r.error === 'email' ? 'Cette adresse e-mail a déjà un compte' : 'Ce nom d’utilisateur est déjà pris', field: r.error });
  setSid(req, res, await db.createSession(r.user.id));
  res.json({ user: await presentUser(r.user), token: res.locals.sid });
}));
auth.post('/login', throttle, wrap(async (req, res) => {
  const u = await db.login(String(req.body?.email || '').trim(), String(req.body?.password || ''));
  if (!u) return res.status(401).json({ error: 'E-mail ou mot de passe incorrect' });
  setSid(req, res, await db.createSession(u.id));
  res.json({ user: await presentUser(u), token: res.locals.sid });
}));
auth.post('/logout', wrap(async (req, res) => { await db.endSession(sidOf(req)); res.clearCookie(SID, { path: '/' }); res.json({ ok: true }); }));
app.use('/api/auth', auth);

// ---- Social: like / save / share / comments / follow / citizen card / messages / profile (all stored in Postgres) ----
const social = express.Router();
social.use(needDb);
const clipOr404 = async (req, res) => {
  if (!clipId(req.params.id)) { res.status(400).json({ error: 'requête invalide' }); return null; }
  const row = await clipById(req.params.id);
  if (!row) res.status(404).json({ error: 'clip introuvable' });
  return row;
};
const flag = (req) => (typeof req.body?.on === 'boolean' ? req.body.on : true);
social.put('/clips/:id/like', needViewer, wrap(async (req, res) => { const c = await clipOr404(req, res); if (!c) return; res.json(await db.setLike(req.viewer.id, c.id, flag(req))); }));
social.put('/clips/:id/save', needViewer, wrap(async (req, res) => { const c = await clipOr404(req, res); if (!c) return; res.json(await db.setSave(req.viewer.id, c.id, flag(req))); }));
social.post('/clips/:id/share', wrap(async (req, res) => {
  const c = await clipOr404(req, res); if (!c) return;
  const ch = ['link', 'native', 'whatsapp', 'message'].includes(req.body?.channel) ? req.body.channel : 'link';
  res.json(await db.addShare(req.viewer?.id, c.id, ch));
}));
social.get('/clips/:id/comments', wrap(async (req, res) => { const c = await clipOr404(req, res); if (!c) return; res.json({ comments: await db.listComments(c.id) }); }));
social.post('/clips/:id/comments', needViewer, wrap(async (req, res) => {
  const c = await clipOr404(req, res); if (!c) return;
  const body = String(req.body?.body || '').trim().slice(0, 500);
  if (!body) return res.status(400).json({ error: 'commentaire vide' });
  { const m = await firstRefusal([body], { allowTrivial: true }); if (m) return res.status(422).json({ error: m, code: 'moderation' }); }
  const own = await db.ownerPrefs(c.id), wc = own?.prefs?.who_comments || 'everyone';
  if (own && own.id !== req.viewer.id && (wc === 'nobody' || (wc === 'followers' && !(await db.isFollowerOf(req.viewer.id, own.id))))) return res.status(403).json({ error: wc === 'nobody' ? 'Les commentaires sont désactivés pour ce créateur' : 'Seuls les abonnés peuvent commenter' });
  res.json({ ...(await db.addComment(req.viewer.id, c.id, body)), name: req.viewer.display_name });
}));
const followHandle = async (req, res, handle) => {
  const u = await db.citizen(String(handle).slice(0, 80), null);
  if (!u) return res.status(404).json({ error: 'créateur introuvable' });
  const r = await db.setFollow(req.user.id, u.id, flag(req));
  if (r.error) return res.status(400).json({ error: 'vous ne pouvez pas vous suivre vous-même' });
  res.json(r);
};
social.put('/clips/:id/follow', needUser, wrap(async (req, res) => { const c = await clipOr404(req, res); if (!c) return; const r = await db.setFollow(req.user.id, c.author_id, flag(req)); if (r.error) return res.status(400).json({ error: 'vous ne pouvez pas vous suivre vous-même' }); res.json(r); }));
social.put('/users/:handle/follow', needUser, wrap(async (req, res) => followHandle(req, res, req.params.handle)));
const PRIVACY = ['public', 'private', 'followers'];
const profileOf = async (req, handle) => {
  const u = await db.citizen(String(handle).slice(0, 80), req.viewer?.id || req.user?.id);
  if (!u) return null;
  // a private profile shows only avatar + name (and the follow-request button) until the owner accepts the visitor
  const me = req.user?.id === u.id, hidden = u.private_profile && !me && u.follow_status !== 'accepted';
  const base = { handle: u.handle, name: u.display_name, me, private: hidden, privateProfile: u.private_profile, follow_status: u.follow_status || null, following_by_me: u.follow_status === 'accepted', requested: u.follow_status === 'pending', avatar: u.avatar_key && configured ? await mediaUrl(u.avatar_key) : null, _id: u.id };
  if (hidden) return base;
  return { ...base, citizenId: `#${u.year}-${u.seq}`, verified: u.clips > 0, clips: u.clips, followers: u.followers, following: u.following, allowMessages: u.allow_messages, bio: u.bio, city: u.city, link: u.link, cover: u.cover_key && configured ? await mediaUrl(u.cover_key) : null };
};
social.get('/citizen/:handle', wrap(async (req, res) => { const p = await profileOf(req, req.params.handle); if (!p) return res.status(404).json({ error: 'créateur introuvable' }); delete p._id; res.json(p); }));
social.get('/users/:handle', wrap(async (req, res) => { const p = await profileOf(req, req.params.handle); if (!p) return res.status(404).json({ error: 'créateur introuvable' }); delete p._id; res.json(p); }));
social.get('/users/:handle/clips', wrap(async (req, res) => {
  const p = await profileOf(req, req.params.handle); if (!p) return res.status(404).json({ error: 'créateur introuvable' });
  if (p.private) return res.json({ clips: [], next: null, private: true });
  const { rows, next } = await dbFeed({ limit: 30, authorHandle: p.handle, viewerId: req.user?.id });
  res.json({ clips: await presentAll(req, rows), next });
}));
social.get('/users/:handle/followers', wrap(async (req, res) => {
  const p = await profileOf(req, req.params.handle); if (!p) return res.status(404).json({ error: 'créateur introuvable' });
  res.json({ followers: p.private ? [] : await db.followers(p._id), private: p.private });
}));
social.post('/messages', needViewer, wrap(async (req, res) => {
  const body = String(req.body?.body || '').trim().slice(0, 1000);
  if (!body) return res.status(400).json({ error: 'message vide' });
  { const m = await firstRefusal([body], { allowTrivial: true }); if (m) return res.status(422).json({ error: m, code: 'moderation' }); }
  const to = await db.citizen(String(req.body?.to || ''), null);
  if (!to) return res.status(404).json({ error: 'destinataire introuvable' });
  if (req.viewer.id === to.id) return res.status(400).json({ error: 'destinataire invalide' });
  if (!to.allow_messages) return res.status(403).json({ error: 'Ce créateur n’accepte pas les messages' });
  res.json(await db.sendMessage(req.viewer.id, to.id, clipId(req.body?.clip) ? req.body.clip : null, body));
}));
social.get('/messages', needViewer, wrap(async (req, res) => {
  const w = String(req.query.with || '').slice(0, 80);
  if (!w) return res.json({ conversations: await db.conversations(req.viewer.id) });
  const t = await db.thread(req.viewer.id, w); if (!t) return res.status(404).json({ error: 'créateur introuvable' });
  res.json(t);
}));
const normPhone = (v) => { const t = String(v ?? '').trim(), d = t.replace(/\D/g, ''); return d.length < 6 || d.length > 15 ? '' : (t.startsWith('+') ? '+' : '') + d; };
social.post('/contacts/activate', needUser, wrap(async (req, res) => {
  const list = req.body?.contacts;
  if (!Array.isArray(list) || list.length > 500) return res.status(400).json({ error: 'contacts : 500 maximum' });
  const rows = new Map();
  for (const c of list) { const name = String(c?.name ?? '').trim().slice(0, 120); for (const t of (Array.isArray(c?.tel) ? c.tel : []).slice(0, 5)) { const p = normPhone(t); if (p) rows.set(p, name); } }
  res.json({ activated: true, saved: rows.size, total: await db.activateContacts(req.user.id, rows) });
}));
social.get('/contacts', needUser, wrap(async (req, res) => res.json(await db.linkedContacts(req.user.id))));
social.get('/me', wrap(async (req, res) => res.json({ user: await presentUser(req.user), unread: req.user ? await db.unreadCount(req.user.id) : 0 })));
social.get('/me/saved', needViewer, wrap(async (req, res) => res.json({ clips: await presentAll(req, await db.savedClips(req.viewer.id)) })));
const MEDIA_EXT = { photo: { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif' }, video: { mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', m4v: 'video/mp4', '3gp': 'video/3gpp' }, pdf: { pdf: 'application/pdf' } };
const MEDIA_MAX = { photo: 25 * 1048576, video: 500 * 1048576 };
const profileKeyOk = (uid, k) => typeof k === 'string' && k.startsWith(`profile/${uid}/`) && /^profile\/[\w-]+\/[\w.-]+\.(jpg|jpeg|png|webp|gif|mp4|mov|webm|m4v|3gp|pdf)$/.test(k);
const needR2 = (req, res, next) => configured ? next() : res.status(503).json({ error: 'Stockage R2 non configuré' });
// Presigned PUT straight to R2 for profile photos, cover, avatar and gallery items.
social.post('/me/upload-url', needUser, needR2, wrap(async (req, res) => {
  const slot = String(req.body?.slot || ''), ext = String(req.body?.ext || '').toLowerCase().replace('jpeg', 'jpg'), size = Number(req.body?.size);
  const kind = slot === 'video' ? 'video' : slot === 'pdf' ? 'pdf' : ['avatar', 'cover', 'photo'].includes(slot) ? 'photo' : null;
  if (!kind) return res.status(400).json({ error: 'type invalide' });
  const ct = MEDIA_EXT[kind][ext] || MEDIA_EXT[kind][ext === 'jpg' ? 'jpeg' : ext];
  if (!ct) return res.status(400).json({ error: kind === 'pdf' ? 'Seuls les PDF sont acceptés ici.' : kind === 'photo' ? 'Ce format de photo de profil n’est pas lisible partout. Que faire : enregistrez-la en JPG ou PNG puis réessayez (هاد الصيغة ما كتخدمش، جرب JPG).' : 'Ce format de vidéo de profil n’est pas lisible partout. Que faire : exportez-la en MP4 puis réessayez, ou publiez-la comme clip normal (تقدر تنشرها كمقطع عادي بأي صيغة).' });
  if (!(size > 0) || size > R2_MAX) return res.status(400).json({ error: 'Taille invalide (limite technique de R2 : 5 TB).' });
  const key = `profile/${req.user.id}/${slot}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.${ext}`;
  const url = await getSignedUrl(s3, new PutObjectCommand({ Bucket: R2_BUCKET, Key: key, ContentType: ct, CacheControl: IMMUTABLE }), { expiresIn: 3600 });
  res.json({ key, url, contentType: ct, cacheControl: IMMUTABLE });
}));
// Registers an uploaded gallery item (after checking it exists in R2).
social.post('/me/media', needUser, needR2, wrap(async (req, res) => {
  const kind = ['video', 'photo', 'pdf'].includes(req.body?.kind) ? req.body.kind : null, key = req.body?.key;
  if (!kind || !profileKeyOk(req.user.id, key) || !key.includes(`/${kind}-`)) return res.status(400).json({ error: 'requête invalide' });
  try { await s3.send(new HeadObjectCommand({ Bucket: R2_BUCKET, Key: key })); } catch { return res.status(404).json({ error: 'Fichier absent de R2 : envoi incomplet' }); }
  const privacy = PRIVACY.includes(req.body?.privacy) ? req.body.privacy : 'public';
  const m = await db.addMedia(req.user.id, kind, key, privacy);
  res.json({ media: m ? { id: m.id, kind, privacy, url: await mediaUrl(key), createdAt: m.created_at } : null });
}));
social.delete('/me/media/:id', needUser, wrap(async (req, res) => {
  const key = /^\d+$/.test(req.params.id) ? await db.deleteMedia(req.user.id, req.params.id) : null;
  if (!key) return res.status(404).json({ error: 'introuvable' });
  if (configured) s3.send(new DeleteObjectCommand({ Bucket: R2_BUCKET, Key: key })).catch(() => {});
  res.json({ ok: true });
}));
social.get('/users/:handle/media', wrap(async (req, res) => {
  const p = await profileOf(req, req.params.handle); if (!p) return res.status(404).json({ error: 'créateur introuvable' });
  const kind = req.query.kind === 'video' ? 'video' : 'photo';
  if (p.private) return res.json({ items: [], private: true });
  const rows = configured ? await db.listMedia(p._id, kind, req.user?.id) : [];
  res.json({ items: await Promise.all(rows.map(async (r) => ({ id: r.id, kind: r.kind, privacy: r.privacy, url: await mediaUrl(r.key), createdAt: r.created_at }))) });
}));
social.patch('/me/media/:id', needUser, wrap(async (req, res) => {
  if (!/^\d+$/.test(req.params.id) || !PRIVACY.includes(req.body?.privacy)) return res.status(400).json({ error: 'requête invalide' });
  if (!(await db.setMediaPrivacy(req.user.id, req.params.id, req.body.privacy))) return res.status(404).json({ error: 'introuvable' });
  res.json({ ok: true, privacy: req.body.privacy });
}));
social.patch('/clips/:id/privacy', needUser, wrap(async (req, res) => {
  if (!clipId(req.params.id) || !PRIVACY.includes(req.body?.privacy)) return res.status(400).json({ error: 'requête invalide' });
  if (!(await db.setClipPrivacy(req.user.id, req.params.id, req.body.privacy))) return res.status(404).json({ error: 'clip introuvable' });
  res.json({ ok: true, privacy: req.body.privacy });
}));
social.patch('/clips/:id/download', needUser, wrap(async (req, res) => {
  if (!clipId(req.params.id) || typeof req.body?.allow !== 'boolean') return res.status(400).json({ error: 'requête invalide' });
  if (!(await db.setClipDownload(req.user.id, req.params.id, req.body.allow))) return res.status(404).json({ error: 'clip introuvable' });
  res.json({ ok: true, allow: req.body.allow });
}));
social.patch('/clips/:id/edit', needUser, wrap(async (req, res) => {
  if (!clipId(req.params.id)) return res.status(400).json({ error: 'requête invalide' });
  const b = req.body || {}, f = {};
  { const m = (await refuseTitle(b.title)) || (await firstRefusal([b.description, b.overlayText], { allowTrivial: true })); if (m) return res.status(422).json({ error: m, code: 'moderation' }); }
  if ('title' in b) { if (typeof b.title !== 'string' || !b.title.trim() || b.title.length > 120) return res.status(400).json({ error: 'titre invalide' }); f.title = b.title.trim(); }
  if ('description' in b) { if (typeof b.description !== 'string' || b.description.length > 2000) return res.status(400).json({ error: 'description invalide' }); f.description = b.description.trim(); }
  for (const k of ['trimStart', 'trimEnd']) if (k in b) { if (b[k] !== null && !(Number.isFinite(b[k]) && b[k] >= 0)) return res.status(400).json({ error: 'coupe invalide' }); f[k] = b[k]; }
  if ('trimStart' in f && 'trimEnd' in f && f.trimStart !== null && f.trimEnd !== null && f.trimEnd <= f.trimStart) return res.status(400).json({ error: 'la fin doit suivre le début' });
  if ('accessories' in b) { if (!Array.isArray(b.accessories) || b.accessories.length > 6 || b.accessories.some((x) => typeof x !== 'string' || !x || x.length > 8 || /\s/.test(x))) return res.status(400).json({ error: 'accessoires invalides' }); f.accessories = b.accessories.join(' '); }
  if ('overlayText' in b) { if (typeof b.overlayText !== 'string' || b.overlayText.length > 80) return res.status(400).json({ error: 'texte invalide' }); f.overlayText = b.overlayText.trim(); }
  if ('filter' in b) { if (!['', 'bw', 'sepia', 'warm', 'cool', 'contrast', 'soft'].includes(b.filter)) return res.status(400).json({ error: 'filtre invalide' }); f.filter = b.filter; }
  if ('watermark' in b) { if (typeof b.watermark !== 'boolean') return res.status(400).json({ error: 'watermark invalide' }); f.watermark = b.watermark; }
  if (!(await db.editClip(req.user.id, req.params.id, f))) return res.status(404).json({ error: 'clip introuvable' });
  res.json({ ok: true });
}));
social.delete('/clips/:id', needUser, wrap(async (req, res) => {
  if (!clipId(req.params.id)) return res.status(400).json({ error: 'requête invalide' });
  const keys = await db.deleteClip(req.user.id, req.params.id);
  if (!keys) return res.status(403).json({ error: 'Seul le propriétaire peut supprimer ce clip' });
  if (configured) for (const Key of keys) s3.send(new DeleteObjectCommand({ Bucket: R2_BUCKET, Key })).catch(() => {});
  res.json({ ok: true });
}));
social.post('/clips/:id/view', wrap(async (req, res) => {
  const c = await clipOr404(req, res); if (!c) return;
  res.json({ views: await db.addView(c.id, req.user?.id) });
}));
social.post('/clips/:id/report', needViewer, wrap(async (req, res) => {
  const c = await clipOr404(req, res); if (!c) return;
  const reason = String(req.body?.reason || '').trim().slice(0, 200);
  if (!reason) return res.status(400).json({ error: 'Choisissez un motif' });
  await db.addReport(c.id, req.viewer.id, reason);
  res.json({ ok: true });
}));
social.get('/me/follow-requests', needUser, wrap(async (req, res) => res.json({ requests: await db.pendingRequests(req.user.id) })));
social.post('/me/follow-requests/:handle', needUser, wrap(async (req, res) => {
  if (!(await db.answerRequest(req.user.id, String(req.params.handle).slice(0, 80), req.body?.accept === true))) return res.status(404).json({ error: 'demande introuvable' });
  res.json({ ok: true });
}));
social.put('/clips/:id/favorite', needUser, wrap(async (req, res) => { const c = await clipOr404(req, res); if (!c) return; res.json(await db.setFavorite(req.user.id, c.id, flag(req))); }));
social.patch('/me', needUser, wrap(async (req, res) => {
  const b = req.body || {}, s = {};
  { const m = (await refuseUsername(typeof b.username === 'string' ? b.username.replace(/^@/, '') : '')) || (await firstRefusal([b.display_name, b.bio, b.city], { allowTrivial: true })); if (m) return res.status(422).json({ error: m, code: 'moderation' }); }
  for (const k of ['notifications', 'private_profile', 'allow_messages']) if (typeof b[k] === 'boolean') s[k] = b[k];
  if (typeof b.display_name === 'string') { const n = b.display_name.trim().slice(0, 40); if (n.length < 2) return res.status(400).json({ error: 'Nom trop court', field: 'name' }); s.display_name = n; }
  if (typeof b.username === 'string') { const h = b.username.trim().replace(/^@/, '').toLowerCase(); if (!/^[a-z0-9_.]{3,24}$/.test(h)) return res.status(400).json({ error: 'Nom d’utilisateur : 3 à 24 caractères (lettres, chiffres, _ ou .)', field: 'username' }); if (h !== req.user.handle) s.handle = h; }
  if (typeof b.bio === 'string') s.bio = b.bio.trim().slice(0, 300);
  if (b.prefs && typeof b.prefs === 'object') {
    const p = {}, x = b.prefs;
    if (x.notif && typeof x.notif === 'object') p.notif = Object.fromEntries(['clip', 'like', 'comment', 'follow'].map((k) => [k, x.notif[k] !== false]));
    if (['everyone', 'followers', 'nobody'].includes(x.who_comments)) p.who_comments = x.who_comments;
    if (['everyone', 'nobody'].includes(x.who_download)) p.who_download = x.who_download;
    if (/^#[0-9a-f]{6}$/i.test(x.accent || '')) p.accent = x.accent.toLowerCase();
    if (typeof x.lang === 'string' && /^[a-z]{2,3}$/.test(x.lang)) p.lang = x.lang;
    if (x.notif_seen === true) p.notif_seen = new Date().toISOString();
    s.prefs = p;
  }
  if (typeof b.city === 'string') s.city = b.city.trim().slice(0, 60);
  if (typeof b.link === 'string') {
    let l = b.link.trim().slice(0, 200);
    if (l) { if (!/^https?:\/\//i.test(l)) l = 'https://' + l; try { const u = new URL(l); if (!/^https?:$/.test(u.protocol) || !u.hostname.includes('.')) throw 0; l = u.href; } catch { return res.status(400).json({ error: 'Lien invalide', field: 'link' }); } }
    s.link = l;
  }
  for (const [k, col] of [['avatar_key', 'avatar_key'], ['cover_key', 'cover_key']]) if (b[k] != null) {
    if (!profileKeyOk(req.user.id, b[k]) || !b[k].includes(`/${k.split('_')[0]}-`)) return res.status(400).json({ error: 'image invalide' });
    s[col] = b[k];
  }
  const r = await db.updateSettings(req.user.id, s);
  if (r.error) return res.status(409).json({ error: 'Ce nom d’utilisateur est déjà pris', field: 'username' });
  res.json({ user: await presentUser(r.user) });
}));
social.post('/me/password', needUser, throttle, wrap(async (req, res) => {
  const cur = String(req.body?.current || ''), next = String(req.body?.next || '');
  if (next.length < 8 || next.length > 200) return res.status(400).json({ error: 'Nouveau mot de passe : 8 caractères minimum' });
  if (!(await db.changePassword(req.user.id, cur, next))) return res.status(403).json({ error: 'Mot de passe actuel incorrect' });
  res.json({ ok: true });
}));
social.get('/notifications', needUser, wrap(async (req, res) => {
  const pr = req.user.prefs || {}, n = pr.notif || {};
  const types = { clip: n.clip !== false, like: n.like !== false, comment: n.comment !== false, follow: n.follow !== false };
  if (!req.user.notifications) return res.json({ items: [], fresh: 0, off: true });
  res.json(await db.notificationFeed(req.user.id, types, pr.notif_seen));
}));
social.post('/support', throttle, wrap(async (req, res) => {
  const kind = req.body?.kind === 'bug' ? 'bug' : 'contact', message = String(req.body?.message || '').trim().slice(0, 2000), contact = String(req.body?.contact || '').trim().slice(0, 200);
  if (message.length < 5) return res.status(400).json({ error: 'Décrivez votre message en quelques mots' });
  await db.addSupport(req.user?.id || null, kind, message, contact);
  console.log(`[support] ${kind} from ${req.user?.handle || 'anonymous'}`);
  res.json({ ok: true });
}));
social.post('/me/check-password', needUser, throttle, wrap(async (req, res) => res.json({ ok: await db.passwordOk(req.user.id, req.body?.password) })));
social.delete('/me', needUser, wrap(async (req, res) => {
  const keys = await db.deleteAccount(req.user.id, String(req.body?.password || ''));
  if (!keys) return res.status(403).json({ error: 'Mot de passe incorrect' });
  res.clearCookie(SID, { path: '/' });
  if (configured) for (const Key of keys) s3.send(new DeleteObjectCommand({ Bucket: R2_BUCKET, Key })).catch(() => {});
  res.json({ ok: true });
}));
app.use('/api', social);

// One DB row per clip (id is the primary key, so a retry can never create a duplicate).
api.post('/publish', needDb, needUser, wrap(async (req, res) => {
  const { key, title = '', description = '', comment = '', musicId = null, enhancement = {}, poster = false, trim = null, filter = '', privacy = 'public', look = null, cuts = [], audio: audioReq = null } = req.body;
  if (!PRIVACY.includes(privacy)) return res.status(400).json({ error: 'visibilité invalide' });
  if (!keyOk(key)) return res.status(400).json({ error: 'bad request' });
  if (String(title).trim().length < 2 || /\b(?:VID|IMG|MOV|MVI|PXL|DSC|WA)[-_ ]*\d/i.test(title)) return res.status(400).json({ error: 'Titre refusé car il ressemble à un nom de fichier (IMG_1234). Que faire : écrivez un vrai titre qui dit ce que montre votre clip.\nالعنوان تمنع حيت كيشبه اسم ملف بحال IMG_1234. شنو تدير: كتب عنوان حقيقي كيشرح المحتوى.', field: 'title' });
  { const m = (await refuseTitle(title)) || (await firstRefusal([description, comment, req.body.overlayText], { allowTrivial: true })); if (m) return res.status(422).json({ error: m, code: 'moderation' }); }
  const music = musicId ? musicById(musicId) : null;
  if (musicId && !music) return res.status(400).json({ error: 'musique inconnue' });
  const fx = { eclairage: Number(enhancement.eclairage) || 0, couleur: Number(enhancement.couleur) || 0, cartoon: !!enhancement.cartoon };
  let pk = null;
  if (poster) { try { await s3.send(new HeadObjectCommand({ Bucket: R2_BUCKET, Key: posterKey(key) })); pk = posterKey(key); } catch {} }
  const tr = trim && Number.isFinite(+trim.start) && Number.isFinite(+trim.end) && +trim.start >= 0 && +trim.end - +trim.start >= 1 ? { start: +trim.start, end: +trim.end } : null;
  if (filter && !FILTERS[filter]) return res.status(400).json({ error: 'filtre inconnu' });
  const lk = look && typeof look === 'object' ? Object.fromEntries(['brightness', 'contrast', 'saturation', 'temperature'].map((k) => [k, Math.max(-100, Math.min(100, Number(look[k]) || 0))])) : null;
  const cutList = (Array.isArray(cuts) ? cuts : []).slice(0, 20).map((c) => [Number(c?.[0]), Number(c?.[1])]).filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b) && a >= 0 && b > a);
  const au = aud.cleanAudio(audioReq);
  let tracks = [];
  if (au) { try { tracks = await Promise.all(au.tracks.map(async (t) => ({ ...t, file: await aud.resolveTrack(t.ref, req.user.id) }))); } catch (e) { return res.status(e.status || 400).json({ error: e.message }); } }
  // Compression can take minutes on a big file: run it as a background job; the client polls /publish/:id (same job map as /extract).
  const id = crypto.randomBytes(8).toString('hex');
  const job = { id, userId: req.user.id, step: 'compress', pct: 0 };
  jobs.set(id, job); setTimeout(() => jobs.delete(id), 6 * 3600 * 1000).unref();
  (async () => {
    const rend = await transcode({ s3, bucket: R2_BUCKET, key, id: idOf(key), posterKey: pk, onNotice: (n) => { job.notice = n; }, trim: tr, filter, look: lk, cuts: cutList, audio: au && { ...au, tracks } });
    const row = await upsertClip({
      id: idOf(key), userId: req.user.id, key, posterKey: pk, v720Key: rend.v720, v360Key: rend.v360, title: String(title).trim().slice(0, 120),
      description: String(description).slice(0, 2200), comment: String(comment).slice(0, 2200),
      privacy, musicId, musicName: music?.name || null, musicArtist: music?.artist || null, enhancement: fx,
    });
    Object.assign(job, { step: 'done', pct: 100, clip: (await presentAll(req, [row]))[0] });
  })().catch((e) => { console.error('[publish]', e.message); if (e.moderation) { for (const Key of [key, pk].filter(Boolean)) s3.send(new DeleteObjectCommand({ Bucket: R2_BUCKET, Key })).catch(() => {}); return Object.assign(job, { step: 'error', error: e.message, code: 'moderation' }); } Object.assign(job, { step: 'error', error: /\.(jpe?g|png|heic|heif|webp|gif|avif|bmp)$/i.test(key) ? 'Cette image n’a pas pu être convertie. Réessayez avec une image JPG.\nهاد الصورة ما قدرناش نحولوها، عاود جرب بصيغة JPG.' : 'Ce fichier n’a pas pu être converti (fichier endommagé ou format que le serveur ne sait pas lire). Essayez de l’exporter en MP4 puis réessayez. Détail : ' + e.message.slice(0, 160) }); });
  res.json({ id });
}));

api.post('/upload/abort', wrap(async (req, res) => {
  const { key, uploadId } = req.body;
  if (!upKeyOk(key) || !uploadId) return res.status(400).json({ error: 'bad request' });
  await s3.send(new AbortMultipartUploadCommand({ Bucket: R2_BUCKET, Key: key, UploadId: uploadId }));
  res.json({ ok: true });
}));

const findKey = async (id) => { const row = dbConfigured ? await clipById(id) : null; if (row) return row.key; for (const e of Object.keys(TYPES)) { const k = `clips/${id}.${e}`; try { await s3.send(new HeadObjectCommand({ Bucket: R2_BUCKET, Key: k })); return k; } catch {} } return null; };
const clipId = (id) => typeof id === 'string' && /^[\w.-]+$/.test(id) && id.length < 80;

// One clip by id (deep link /c/:id).
api.get('/clips/:id', needDb, wrap(async (req, res) => {
  if (!clipId(req.params.id)) return res.status(400).json({ error: 'bad request' });
  const row = await clipById(req.params.id);
  if (!row || !(await db.clipVisible(row.id, req.user?.id))) return res.status(404).json({ error: 'clip introuvable' });
  res.set('Cache-Control', 'no-store').json((await presentAll(req, [row]))[0]);
}));

// Download: redirect to a short-lived signed R2 URL (bytes never pass through this server).
api.get('/clips/:id/download', wrap(async (req, res) => {
  if (!clipId(req.params.id)) return res.status(400).json({ error: 'bad request' });
  const key = await findKey(req.params.id);
  if (!key) return res.status(404).json({ error: 'clip introuvable' });
  const row = dbConfigured ? await clipById(req.params.id) : null;
  const op = row && row.author_id !== req.user?.id ? await db.ownerPrefs(req.params.id) : null;
  if (op?.prefs?.who_download === 'nobody') return res.status(403).json({ error: 'Le créateur a désactivé les téléchargements' });
  if (row && !row.allow_download && row.author_id !== req.user?.id) return res.status(403).json({ error: 'Le propriétaire a désactivé le téléchargement' });
  const url = await getSignedUrl(s3, new GetObjectCommand({
    Bucket: R2_BUCKET, Key: key,
    ResponseContentDisposition: `attachment; filename="${key.slice(6)}"`,
  }), { expiresIn: 300 });
  res.set('Cache-Control', 'no-store').redirect(302, url);
}));

// The feed: straight from the database, newest first, keyset-paginated (?limit=&before=).
api.get('/clips', needDb, wrap(async (req, res) => {
  const { rows, next } = await dbFeed({ limit: Number(req.query.limit) || 10, before: /^[\w:.+-]+_[\w.-]+$/.test(req.query.before || '') ? req.query.before : undefined, q: String(req.query.q || '').trim().slice(0, 80) || undefined, viewerId: req.user?.id });
  res.set('Cache-Control', 'no-store').json({ clips: await presentAll(req, rows), next, build: BUILD_ID });
}));

// One-time import of clips that already live in R2 (old meta/*.json records) into the database.
async function backfill() {
  if (!configured || !dbConfigured) return;
  const known = await knownKeys(); let n = 0, token;
  do {
    const r = await s3.send(new ListObjectsV2Command({ Bucket: R2_BUCKET, Prefix: 'clips/', ContinuationToken: token }));
    token = r.IsTruncated ? r.NextContinuationToken : undefined;
    for (const o of (r.Contents || []).filter((o) => keyOk(o.Key) && !known.has(o.Key))) {
      let m = {};
      try { const g = await s3.send(new GetObjectCommand({ Bucket: R2_BUCKET, Key: metaKey(o.Key) })); m = JSON.parse(await g.Body.transformToString()); } catch {}
      await upsertClip({
        id: idOf(o.Key), userId: getDefaultUserId(), key: o.Key, title: m.title || '', description: m.description || '', comment: m.comment || '',
        musicId: m.music?.id || null, musicName: m.music?.name || null, musicArtist: m.music?.artist || null, enhancement: m.enhancement || {},
        createdAt: m.publishedAt || o.LastModified.toISOString(),
      }); n++;
    }
  } while (token);
  if (n) console.log(`[db] imported ${n} existing clip(s) from R2`);
}
// Clips published before compression existed get their 720p/360p renditions in the background, one at a time.
async function backfillRenditions() {
  if (!configured || !dbConfigured) return;
  const { rows } = await db.pool.query('SELECT id, key FROM clips.clips WHERE v720_key IS NULL ORDER BY created_at DESC');
  for (const r of rows) {
    try {
      const o = await transcode({ s3, bucket: R2_BUCKET, key: r.key, id: r.id, skipGuard: true });
      await db.pool.query('UPDATE clips.clips SET v720_key = $2, v360_key = $3 WHERE id = $1', [r.id, o.v720, o.v360]);
      console.log(`[transcode] backfilled ${r.id}`, o.sizes);
    } catch (e) { console.error(`[transcode] backfill ${r.id} failed:`, e.message); }
  }
}
migrate().then(() => { console.log(dbConfigured ? '[db] ready' : '[db] DATABASE_URL not set'); return backfill(); }).then(backfillRenditions)
  .catch((e) => console.error('[db] startup failed:', e.message));

app.get('/api/config', async (req, res) => {
  const h = await checkBucket(req.query.force === '1');
  res.json({ configured, db: dbConfigured, cdn: !!CDN, build: BUILD_ID, bucketOk: !!h.ok, error: h.ok ? undefined : h.error });
});
app.use('/api', api);
app.use('/vendor/ffmpeg', express.static(nm('@ffmpeg/ffmpeg/dist/esm')));
app.use('/vendor/core', express.static(nm('@ffmpeg/core/dist/esm')));
const vars = { BRAND_NAME, TAB_LABEL, CANONICAL_URL, BUILD_ID, SITE_URL: process.env.MAIN_SITE_URL || 'https://gdnaarena.app/' };
const template = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
const attr = (t) => String(t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const render = (extra = {}) => template.replace(/\{\{(\w+)\}\}/g, (_, k) => attr({ ...vars, OG_TITLE: BRAND_NAME, PAGE_URL: CANONICAL_URL, ...extra }[k] ?? ''));
const indexHtml = render();
const noStore = (res) => res.set('Cache-Control', 'no-store').set('X-Build-Id', BUILD_ID);
const sendIndex = (req, res) => noStore(res).type('html').send(indexHtml);
// Shared clip link: same app, with the clip's title in the link preview.
app.get('/c/:id', async (req, res) => {
  const id = req.params.id; let title = '';
  if (dbConfigured && clipId(id)) { const m = await clipById(id).catch(() => null); title = (m?.description || m?.title || '').split('\n')[0].slice(0, 90); }
  noStore(res).type('html').send(render({ OG_TITLE: title ? `${title} - ${BRAND_NAME}` : BRAND_NAME, PAGE_URL: `${CANONICAL_URL}/c/${id}` }));
});
app.get(['/', '/index.html', '/arena-clips', '/arena-clips/*splat', '/arena-race', '/arena-race/*splat', '/arena-appel', '/arena-appel/*splat'], sendIndex);   // /arena-clips = direct link to the Clips feed
app.use(express.static(path.join(__dirname, 'public'), { index: false, setHeaders: (res) => res.set('Cache-Control', 'no-cache') }));
app.use(sendIndex);

const port = process.env.PORT || 8080;
app.listen(port, '0.0.0.0', () => console.log(`listening on ${port}, R2 ${configured ? 'configured' : 'NOT configured'}`));
