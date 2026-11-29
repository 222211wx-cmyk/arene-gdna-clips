// Whole-clip guardian, run after upload and before the clip is converted or published. Needs OPENAI_API_KEY.
//  BLOCK the whole video: explicit sexual picture (score >= EXPLICIT), a cover that is not clean, any sexual/minors signal,
//    suggestive shots that are not short (> 30 % of the sampled frames), racist speech, or more than 3 bad words.
//  CUT smartly: up to 3 insult / sexual words -> that moment is muted with a beep; a short suggestive shot -> blurred.
//  The user gets one notice: "قطعنا ليك كلمة / لقطة فالدقيقة X باش الفيديو ديالك يدوز".
// With a key set, a check that cannot finish REFUSES the clip (fail closed). Without a key nothing can be checked: skipped and logged.
import { spawn } from 'node:child_process';
import { readFile, readdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { classify, refusalMessage } from './moderate.js';
import { hasAudio, duration } from './audio.js';

const API = () => (process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, '');
const EXPLICIT = 0.7, SUGGESTIVE = 0.35, MAX_SAMPLES = 60, MAX_WORDS = 3, MAX_SUGGESTIVE_SHARE = 0.3, PAD = 0.15;

const run = (cmd, args, ms = 120000) => new Promise((ok, ko) => {
  const p = spawn(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  let err = ''; const t = setTimeout(() => p.kill('SIGKILL'), ms);
  p.stderr.on('data', (d) => { err = (err + d).slice(-1000); });
  p.on('error', (e) => { clearTimeout(t); ko(e); });
  p.on('close', (c) => { clearTimeout(t); c === 0 ? ok() : ko(new Error(`${cmd} exit ${c}: ${err.split('\n').slice(-2).join(' ')}`)); });
});
const refuse = (cats) => Object.assign(new Error(refusalMessage(cats)), { moderation: true, categories: [...cats] });
const unchecked = (why) => Object.assign(new Error('تعذر فحص المحتوى، عاود المحاولة بعد شوية | Vérification du contenu impossible, réessayez (' + why + ')'), { moderation: true, categories: [] });
const mmss = (t) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;

// one picture per `step` seconds (every second for clips up to a minute)
async function sample(src, dir, isImg) {
  if (isImg) { await run('ffmpeg', ['-hide_banner', '-nostdin', '-y', '-i', src, '-frames:v', '1', '-vf', "scale='min(512,iw)':-2", '-q:v', '4', path.join(dir, 'f001.jpg')]); return { step: 1, dur: 0 }; }
  const dur = await duration(src).catch(() => 0);
  const step = dur > 0 ? Math.max(1, Math.ceil(dur / MAX_SAMPLES)) : 1;
  await run('ffmpeg', ['-hide_banner', '-nostdin', '-y', '-i', src, '-an', '-vf', `fps=1/${step},scale='min(512,iw)':-2`, '-frames:v', String(MAX_SAMPLES), '-q:v', '4', path.join(dir, 'f%03d.jpg')], 300000);
  return { step, dur };
}
async function scores(buffers, key) {   // one {sexual, minors} per picture, 16 per request
  const out = [];
  for (let i = 0; i < buffers.length; i += 16) {
    const chunk = buffers.slice(i, i + 16);
    const r = await fetch(`${API()}/moderations`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(90000),
      body: JSON.stringify({ model: 'omni-moderation-latest', input: chunk.map((b) => ({ type: 'image_url', image_url: { url: `data:image/jpeg;base64,${b.toString('base64')}` } })) }),
    });
    if (!r.ok) throw new Error('image moderation HTTP ' + r.status);
    const res = (await r.json()).results || [];
    if (res.length !== chunk.length) throw new Error('image moderation: bad answer');
    for (const x of res) out.push({ sexual: Math.max(x.category_scores?.sexual ?? 0, x.categories?.sexual ? 1 : 0), minors: Math.max(x.category_scores?.['sexual/minors'] ?? 0, x.categories?.['sexual/minors'] ? 1 : 0) });
  }
  return out;
}

// words with times -> the smallest 1-3 word window that breaks a rule, with its category
async function badWords(src, dir, key) {
  if (!(await hasAudio(src))) return [];
  const mp3 = path.join(dir, 'a.mp3');
  await run('ffmpeg', ['-hide_banner', '-nostdin', '-y', '-i', src, '-vn', '-t', '900', '-ac', '1', '-ar', '16000', '-b:a', '32k', mp3], 300000);
  const form = new FormData();
  form.append('model', 'whisper-1'); form.append('response_format', 'verbose_json'); form.append('timestamp_granularities[]', 'word');
  form.append('file', new Blob([await readFile(mp3)], { type: 'audio/mpeg' }), 'a.mp3');
  const r = await fetch(`${API()}/audio/transcriptions`, { method: 'POST', headers: { authorization: `Bearer ${key}` }, body: form, signal: AbortSignal.timeout(300000) });
  if (!r.ok) throw new Error('transcription HTTP ' + r.status);
  const j = await r.json();
  const words = j.words || [];
  if (!words.length && (j.text || '').trim()) { const cats = classify(j.text); return cats.size ? [{ start: 0, end: 0, cats, whole: true }] : []; }   // no timings: cannot cut, so it blocks
  const hits = [];
  for (let i = 0; i < words.length; i++) {
    for (let n = 1; n <= 3 && i + n <= words.length; n++) {
      const text = (a, b) => words.slice(a, b).map((w) => w.word).join(' ');
      const cats = classify(text(i, i + n));
      if (cats.size && (n === 1 || (!classify(text(i, i + n - 1)).size && !classify(text(i + 1, i + n)).size))) { hits.push({ start: words[i].start, end: words[i + n - 1].end, cats }); i += n - 1; break; }
    }
  }
  return hits;
}

const merge = (ranges) => ranges.slice().sort((a, b) => a[0] - b[0]).reduce((m, r) => { const l = m[m.length - 1]; if (l && r[0] <= l[1] + 0.05) l[1] = Math.max(l[1], r[1]); else m.push([r[0], r[1]]); return m; }, []);

// Returns { edits: { mute: [[s,e]], blur: [[s,e]] } | null, notice }. Throws {moderation:true} to refuse the whole clip.
export async function assertMediaClean(src, { isImg = false, poster = null } = {}) {
  const key = process.env.OPENAI_API_KEY;
  if (!key) { console.warn('[guardian] OPENAI_API_KEY not set: video / cover images / speech are NOT checked'); return null; }
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mg-'));
  try {
    let step, dur, shots, sc, words;
    try { ({ step, dur } = await sample(src, dir, isImg)); shots = await Promise.all((await readdir(dir)).filter((f) => /^f\d+\.jpg$/.test(f)).sort().map((f) => readFile(path.join(dir, f)))); if (!shots.length) throw new Error('no frame'); } catch (e) { throw unchecked('frames: ' + String(e.message).slice(0, 80)); }
    try { sc = await scores(poster ? [...shots, poster] : shots, key); } catch (e) { throw unchecked(String(e.message).slice(0, 80)); }
    if (sc.some((x) => x.minors >= 0.05)) throw refuse(new Set(['sexual']));
    if (poster && sc[sc.length - 1].sexual >= SUGGESTIVE) throw refuse(new Set(['sexual']));   // a cover must be clean
    const fs = sc.slice(0, shots.length);
    if (fs.some((x) => x.sexual >= EXPLICIT)) throw refuse(new Set(['sexual']));
    const sugg = fs.map((x, i) => (x.sexual >= SUGGESTIVE ? i : -1)).filter((i) => i >= 0);
    if (isImg && sugg.length) throw refuse(new Set(['sexual']));
    if (sugg.length > Math.max(1, fs.length * MAX_SUGGESTIVE_SHARE)) throw refuse(new Set(['sexual']));   // not a short moment: the whole video goes
    try { words = isImg ? [] : await badWords(src, dir, key); } catch (e) { throw unchecked('speech: ' + String(e.message).slice(0, 80)); }
    const racist = words.filter((w) => w.cats.has('racist') || w.whole);
    if (racist.length) throw refuse(new Set(racist.flatMap((w) => [...w.cats])));
    if (words.length > MAX_WORDS) throw refuse(new Set(words.flatMap((w) => [...w.cats])));
    const blur = merge(sugg.map((i) => [Math.max(0, i * step - step / 2), Math.min(dur || Infinity, i * step + step / 2)]));
    const mute = merge(words.map((w) => [Math.max(0, w.start - PAD), w.end + PAD]));
    if (!blur.length && !mute.length) return { edits: null, notice: null };
    const at = (rs) => rs.map(([s]) => mmss(s)).join('، ');
    const notice = [
      mute.length ? `قطعنا ليك ${mute.length > 1 ? 'كلمات' : 'كلمة'} فالدقيقة ${at(mute)} باش الفيديو ديالك يدوز` : '',
      blur.length ? `قطعنا ليك ${blur.length > 1 ? 'لقطات' : 'لقطة'} فالدقيقة ${at(blur)} باش الفيديو ديالك يدوز` : '',
    ].filter(Boolean).join('\n');
    return { edits: { mute, blur }, notice };
  } finally { rm(dir, { recursive: true, force: true }).catch(() => {}); }
}

// Re-encode the original on its own timeline with the beeps and blurs, so trim / cuts / mix still line up afterwards.
export async function applyEdits(src, edits, dir) {
  const out = path.join(dir, 'clean.mp4');
  const sel = (rs) => rs.map(([s, e]) => `between(t,${s.toFixed(2)},${e.toFixed(2)})`).join('+');
  const hasA = await hasAudio(src);
  const total = await duration(src).catch(() => 0);
  const parts = [];
  parts.push(edits.blur.length ? `[0:v:0]boxblur=luma_radius=min(w\\,h)/8:luma_power=3:enable='${sel(edits.blur)}'[v]` : '[0:v:0]null[v]');
  const args = ['-hide_banner', '-nostdin', '-y', '-i', src];
  if (hasA) {
    parts.push(edits.mute.length ? `[0:a:0]aresample=44100,aformat=channel_layouts=stereo,volume=eval=frame:volume='not(${sel(edits.mute)})'[am]` : '[0:a:0]anull[am]');
    if (edits.mute.length) {
      const gate = edits.mute.map(([s, e]) => `between(t\\,${s.toFixed(2)}\\,${e.toFixed(2)})`).join('+');
      parts.push(`aevalsrc=exprs=0.25*sin(2*PI*1000*t)*(${gate}):s=44100:c=stereo:d=${(total || 36000).toFixed(2)}[bp]`, '[am][bp]amix=inputs=2:duration=first:normalize=0[a]');
    } else parts.push('[am]anull[a]');
  }
  args.push('-filter_complex', parts.join(';'), '-map', '[v]', ...(hasA ? ['-map', '[a]', '-c:a', 'aac', '-b:a', '160k'] : ['-an']),
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', out);
  await run('ffmpeg', args, 60 * 60 * 1000);
  return out;
}
