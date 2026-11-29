// Whole-clip guardian: a refused clip is never published (the video, not just a word). Needs OPENAI_API_KEY.
//  - pictures: up to 8 frames spread over the video, plus the cover image, go through OpenAI's image moderation (nudity, sexual content)
//  - speech: the audio track is transcribed and the words go through the same strict word guardian as titles (insults, sexual talk, racism)
// With a key set, any check that cannot finish REFUSES the clip (fail closed). Without a key nothing can be checked, so it is skipped and logged.
import { spawn } from 'node:child_process';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { classify, refusalMessage } from './moderate.js';
import { hasAudio, duration } from './audio.js';

const API = () => (process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, '');
const SEXUAL_SCORE = 0.35;   // stricter than OpenAI's own "flagged" threshold
const FRAMES = 8;

const run = (cmd, args, ms = 120000) => new Promise((ok, ko) => {
  const p = spawn(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  let err = ''; const t = setTimeout(() => p.kill('SIGKILL'), ms);
  p.stderr.on('data', (d) => { err = (err + d).slice(-1000); });
  p.on('error', (e) => { clearTimeout(t); ko(e); });
  p.on('close', (c) => { clearTimeout(t); c === 0 ? ok() : ko(new Error(`${cmd} exit ${c}: ${err.split('\n').slice(-2).join(' ')}`)); });
});
const refuse = (cats) => Object.assign(new Error(refusalMessage(cats)), { moderation: true, categories: [...cats] });
const unchecked = (why) => Object.assign(new Error('تعذر فحص المحتوى، عاود المحاولة بعد شوية | Vérification du contenu impossible, réessayez (' + why + ')'), { moderation: true, categories: [] });

async function frames(src, dir, isImg) {
  const out = [];
  const times = [];
  if (!isImg) { const d = await duration(src).catch(() => 0); const n = d > 0 ? Math.min(FRAMES, Math.max(1, Math.ceil(d / 3))) : 1; for (let i = 0; i < n; i++) times.push(d > 0 ? +(((i + 0.5) / n) * d).toFixed(2) : 0); } else times.push(0);
  for (let i = 0; i < times.length; i++) {
    const f = path.join(dir, `f${i}.jpg`);
    try { await run('ffmpeg', ['-hide_banner', '-nostdin', '-y', ...(isImg ? [] : ['-ss', String(times[i])]), '-i', src, '-frames:v', '1', '-vf', "scale='min(512,iw)':-2", '-q:v', '4', f]); out.push(await readFile(f)); } catch (e) { if (i === 0) throw e; }
  }
  if (!out.length) throw new Error('no frame');
  return out;
}

async function imagesOk(buffers, key) {
  const r = await fetch(`${API()}/moderations`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(60000),
    body: JSON.stringify({ model: 'omni-moderation-latest', input: buffers.map((b) => ({ type: 'image_url', image_url: { url: `data:image/jpeg;base64,${b.toString('base64')}` } })) }),
  });
  if (!r.ok) throw new Error('image moderation HTTP ' + r.status);
  const results = (await r.json()).results || [];
  if (results.length !== buffers.length) throw new Error('image moderation: bad answer');
  return !results.some((x) => x.categories?.sexual || x.categories?.['sexual/minors'] || (x.category_scores?.sexual ?? 0) >= SEXUAL_SCORE || (x.category_scores?.['sexual/minors'] ?? 0) >= 0.05);
}

async function speechCats(src, dir, key) {
  if (!(await hasAudio(src))) return new Set();
  const mp3 = path.join(dir, 'a.mp3');
  await run('ffmpeg', ['-hide_banner', '-nostdin', '-y', '-i', src, '-vn', '-t', '900', '-ac', '1', '-ar', '16000', '-b:a', '32k', mp3], 300000);
  const form = new FormData();
  form.append('model', 'whisper-1'); form.append('response_format', 'text');
  form.append('file', new Blob([await readFile(mp3)], { type: 'audio/mpeg' }), 'a.mp3');
  const r = await fetch(`${API()}/audio/transcriptions`, { method: 'POST', headers: { authorization: `Bearer ${key}` }, body: form, signal: AbortSignal.timeout(300000) });
  if (!r.ok) throw new Error('transcription HTTP ' + r.status);
  return classify(await r.text());
}

// src: the downloaded original (video or photo); poster: cover image Buffer or null. Throws {moderation:true} to refuse.
export async function assertMediaClean(src, { isImg = false, poster = null } = {}) {
  const key = process.env.OPENAI_API_KEY;
  if (!key) { console.warn('[guardian] OPENAI_API_KEY not set: video / cover images are NOT checked'); return; }
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mg-'));
  try {
    let shots, cats;
    try { shots = await frames(src, dir, isImg); } catch (e) { throw unchecked('frames: ' + e.message.slice(0, 80)); }
    try { if (!(await imagesOk(poster ? [...shots, poster] : shots, key))) throw refuse(new Set(['sexual'])); } catch (e) { if (e.moderation) throw e; throw unchecked(e.message.slice(0, 80)); }
    try { cats = isImg ? new Set() : await speechCats(src, dir, key); } catch (e) { throw unchecked('speech: ' + e.message.slice(0, 80)); }
    if (cats.size) throw refuse(cats);
  } finally { rm(dir, { recursive: true, force: true }).catch(() => {}); }
}
