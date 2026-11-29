// Direct JS port of GDNA-Arena/artifacts/api-server/src/lib/moderate.ts (same rules, same keyword list, same messages, same order of checks).
// Runs AFTER upload, never before. Source of truth stays the parent project: change it there first.
const MIN_MEANINGFUL_LENGTH = 15;

const TRIVIAL_PATTERNS = [
  /^(lol|lmao|haha|hehe|ok|yes|no|wow|omg|nice|good|great|cool|test|hi|hello|hey|sup|yo|yep|nope|true|false|sure|okay|k|kk|lol+|lmao+)\.?[!?]*$/i,
  /^(.)\1{4,}$/,
  /^[^\p{L}\p{N}]+$/u,
  /^(first|first!|1st|gg|ez|wp|rekt|noob|based|cringe|mid|ratio|L|W)\.?!?$/i,
  /^.{1,4}$/,
];

const MEME_TRASH_PATTERNS = [
  /\b(meme|dank meme|bruh|sigma|alpha male|chad|soy|cope|seethe|rent free|touch grass|skill issue|sus|amogus|among us|based and|redpilled)\b/i,
  /\b(sheesh|no cap|fr fr|bussin|slay queen|ate that|understood the assignment|hits different|lowkey highkey|period\.?\s*bestie|it's giving)\b/i,
  /😂{3,}|💀{2,}|🤣{3,}/,
];

// ---- strict keyword guardian -------------------------------------------------------------------------------------
// Three refusal categories (lexicon.js): insult, sexual, racist. Text is normalised (diacritics, tatweel, hamza forms,
// zero-width chars, repeated letters, leetspeak, Arabizi digits) and checked as whole words in four views: plain,
// symbol-stripped ("fu*ck"), spaced-out letters ("f u c k", "ك ل ب"), and leet-decoded ("f**k" -> "fuck").
import { LEXICON } from './lexicon.js';

export const REFUSAL = {
  insult: 'كلام مشين', sexual: 'محتوى إباحي', racist: 'محتوى عنصري',
};
export const refusalMessage = (cats) => `هاد المحتوى مرفوض: ${[...cats].map((c) => REFUSAL[c]).join(' / ')}`;

const ARABIC = /[\u0600-\u06FF]/;
const AR_PREFIXES = ['ال', 'و', 'ف', 'ب', 'ل', 'ك'];
const AR_SUFFIXES = ['ك', 'ي', 'ها', 'هم', 'نا', 'كم'];
const ZERO_WIDTH = /[\u200B-\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF\u00AD]/g;
const HOMOGLYPH = { 'а': 'a', 'е': 'e', 'о': 'o', 'р': 'p', 'с': 'c', 'у': 'y', 'х': 'x', 'к': 'k', 'і': 'i', 'ѕ': 's', 'ј': 'j', 'һ': 'h', 'ԁ': 'd' };
const LEET = { 0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', 7: 't', 8: 'b', 9: 'g' };

// level 1: letters repeated 3+ times become 2 ("fuuuck" -> "fuuck", keeps natural doubles like boob);
// level 2: every repeat becomes 1 ("fuuck" -> "fuck"), used only for keywords without natural doubles.
const collapse = (s, level) => s.replace(level === 1 ? /(\p{L})\1{2,}/gu : /(\p{L})\1+/gu, level === 1 ? '$1$1' : '$1');
function base(text) {
  return String(text ?? '').normalize('NFKC').replace(ZERO_WIDTH, '')
    .replace(/[\u064B-\u065F\u0670\u0640\u06D6-\u06ED]/g, '')   // harakat, tatweel
    .replace(/[أإآٱ]/g, 'ا').replace(/ى/g, 'ي').replace(/[ئی]/g, 'ي').replace(/ؤ/g, 'و').replace(/ة/g, 'ه').replace(/ک/g, 'ك')
    .normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
    .replace(/[аеорсухкіѕјһԁ]/g, (c) => HOMOGLYPH[c]);   // Cyrillic look-alikes typed to dodge the filter
}
export const normalize = (text, level = 1) => collapse(base(text), level);
const squash = (s, level = 1) => normalize(s, level).replace(/\s+/g, ' ').trim();

// Compile the lexicon once.
const AR = []; const LAT = [];   // { cat, words (level 1), aggr (level 2, null when the word has natural doubles), mode }
const entry = (cat, kw, mode) => {
  const words = squash(kw, 1).split(' ').filter(Boolean), aggr = squash(kw, 2).split(' ').filter(Boolean);
  return { cat, mode, words, aggr: words.join(' ') === aggr.join(' ') ? aggr : null, compact: words.join(''), compactAggr: aggr.join('') };
};
for (const [cat, lists] of Object.entries(LEXICON)) {
  for (const kw of lists.ar) AR.push(entry(cat, kw, 'word'));
  for (const raw of lists.lat) {
    let mode = 'word', kw = raw;
    if (kw.endsWith('*')) { mode = 'sub'; kw = kw.slice(0, -1); } else if (kw.startsWith('^')) { mode = 'prefix'; kw = kw.slice(1); }
    LAT.push(entry(cat, kw, mode));
  }
}
const LAT_SUFFIX = /^(s|es|ed|ing|er|ers|y|z|in)?$/;

const tokensOf = (t) => t.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
function mergeSingles(tokens) {   // runs of 3+ one-letter tokens ("f u c k") become one word
  const out = []; let run = [];
  const flush = () => { if (run.length >= 3) out.push(run.join('')); else out.push(...run); run = []; };
  for (const t of tokens) { if ([...t].length === 1 && /\p{L}/u.test(t)) run.push(t); else { flush(); out.push(t); } }
  flush(); return out;
}
const SYMS = /(?<=\p{L})[*_\-.'’`~|·•+#^,;:]+(?=\p{L})/gu;
function views(text) {   // plain, symbol-stripped ("fu*ck"), leet-decoded ("sh1t"), both
  const b = base(text);
  const leetChars = b.replace(/(?<=\p{L})[@$!€](?=\p{L})/gu, (c) => ({ '@': 'a', $: 's', '!': 'i', '€': 'e' })[c]);
  const leet = leetChars.replace(/[\p{L}\p{N}]+/gu, (tok) => (/\p{L}/u.test(tok) ? tok.replace(/[0-9]/g, (d) => LEET[d]) : tok));
  const out = [];
  for (const level of [1, 2]) for (const v of [b, b.replace(SYMS, ''), leet, leet.replace(SYMS, '')]) out.push({ tokens: mergeSingles(tokensOf(collapse(v, level))), aggr: level === 2 });
  return out;
}

function arForms(tok) {
  const out = new Set([tok]); let front = [tok];
  for (let i = 0; i < 2; i++) { const next = []; for (const t of front) for (const p of AR_PREFIXES) if (t.startsWith(p) && t.length > p.length + 1) { out.add(t.slice(p.length)); next.push(t.slice(p.length)); } front = next; }
  for (const f of [...out]) for (const sf of AR_SUFFIXES) if (f.endsWith(sf) && f.length > sf.length + 2) out.add(f.slice(0, -sf.length));
  return out;
}
const phraseAt = (tokens, i, words, eq) => words.every((w, j) => eq(tokens[i + j], w, j));

function scanArabic(tokens, aggr, hits) {
  for (let i = 0; i < tokens.length; i++) {
    if (!ARABIC.test(tokens[i])) continue;
    const forms = arForms(tokens[i]);
    for (const e of AR) {
      if (hits.has(e.cat)) continue;
      const words = aggr ? e.aggr : e.words, compact = aggr ? e.compactAggr : e.compact;
      if (!words) continue;
      if (words.length === 1) { if (forms.has(words[0])) hits.add(e.cat); continue; }
      if (forms.has(compact)) { hits.add(e.cat); continue; }   // glued phrase: ولدالقحبة
      if (i + words.length <= tokens.length && phraseAt(tokens, i, words, (t, w, j) => (j === 0 ? arForms(t).has(w) : t === w || arForms(t).has(w)))) hits.add(e.cat);
    }
  }
}
function scanLatin(tokens, aggr, hits) {
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (!/[a-z0-9]/.test(t)) continue;
    for (const e of LAT) {
      if (hits.has(e.cat)) continue;
      const words = aggr ? e.aggr : e.words, compact = aggr ? e.compactAggr : e.compact;
      if (!words) continue;
      if (words.length > 1) {
        if (t === compact || (i + words.length <= tokens.length && phraseAt(tokens, i, words, (x, w) => x === w))) hits.add(e.cat);
        continue;
      }
      const w = words[0];
      if (e.mode === 'sub' ? t.includes(w) : e.mode === 'prefix' ? t.startsWith(w) : t.startsWith(w) && LAT_SUFFIX.test(t.slice(w.length))) hits.add(e.cat);
    }
  }
}
// Masked words: "f**k", "ك*ب", "sh#t" (symbols stand for one letter each); only keywords of 4+ letters (3+ Arabic).
function scanMasked(text, hits) {
  for (const raw of base(text).split(/\s+/)) {
    const t = raw.replace(/^[^\p{L}\p{N}*#@$%]+|[^\p{L}\p{N}*#@$%]+$/gu, '');
    if (!/[*#@$%]/.test(t) || !/\p{L}/u.test(t) || t.length < 3) continue;
    const re = new RegExp('^' + [...t].map((c) => (/[*#@$%]/.test(c) ? '\\p{L}' : c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))).join('') + '$', 'u');
    for (const e of [...AR, ...LAT]) {
      if (hits.has(e.cat) || e.words.length !== 1 || e.words[0].length !== [...t].length) continue;
      if (e.words[0].length < (ARABIC.test(e.words[0]) ? 3 : 4)) continue;
      if (re.test(e.words[0])) hits.add(e.cat);
    }
  }
}
// Returns the Set of categories hit by `text` (empty = clean).
export function classify(text) {
  text = String(text ?? '').slice(0, 6000);
  const hits = new Set();
  for (const v of views(text)) { scanArabic(v.tokens, v.aggr, hits); scanLatin(v.tokens, v.aggr, hits); }
  scanMasked(text, hits);
  return hits;
}
export function hasBlockedKeyword(text) { return classify(text).size > 0; }

export async function moderateText(text, options) {
  if (!text?.trim()) return { ok: false, reason: 'Empty content' };
  const trimmed = text.trim();
  if (!options?.allowTrivial && trimmed.length < MIN_MEANINGFUL_LENGTH) {
    return { ok: false, reason: 'Content too short — the Empire demands substance. Share something meaningful (15+ characters).' };
  }
  if (!options?.allowTrivial && TRIVIAL_PATTERNS.some((p) => p.test(trimmed))) {
    return { ok: false, reason: 'Trivial content is not permitted in the Empire. Add depth to your message.' };
  }
  if (MEME_TRASH_PATTERNS.some((p) => p.test(trimmed))) {
    return { ok: false, reason: 'Meme/trash content is not allowed. The Empire only accepts Education, Sports, Science, Art, Business, and meaningful Debates.' };
  }
  const key = process.env.OPENAI_API_KEY;   // optional, like the parent (createOptionalOpenAI)
  if (!key) return { ok: true };
  try {
    const r = await fetch('https://api.openai.com/v1/moderations', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` }, body: JSON.stringify({ input: trimmed.slice(0, 2000) }), signal: AbortSignal.timeout(15000) });
    if (!r.ok) return { ok: true };
    const result = (await r.json()).results?.[0];
    if (result?.flagged) {
      const flagged = Object.entries(result.categories).filter(([, v]) => v).map(([k]) => k);
      const mapped = new Set(flagged.map((k) => (k.startsWith('hate') ? 'racist' : k.startsWith('harassment') ? 'insult' : k.startsWith('sexual') ? 'sexual' : null)).filter(Boolean));
      return { ok: false, reason: mapped.size ? refusalMessage(mapped) : `Blocked by content guardian: ${flagged.join(', ')}` };
    }
    return { ok: true };
  } catch { return { ok: true }; }   // fail open, as in the parent
}

export async function validateContent(text, options) {
  if (!text?.trim()) return { ok: false, reason: 'Content cannot be empty.' };
  { const cats = classify(text); if (cats.size) return { ok: false, reason: refusalMessage(cats), categories: [...cats] }; }
  return moderateText(text, options);
}

// Several fields at once (empty ones are skipped); returns the parent's reason string, or null when everything passes.
export async function firstRefusal(texts, options) {
  for (const t of texts) { if (typeof t === 'string' && t.trim()) { const v = await validateContent(t, options); if (!v.ok) return v.reason; } }
  return null;
}
// Parent wording for titles and usernames (routes/empire-media.ts, routes/auth.ts), followed by the exact reason.
export async function refuseTitle(t) { if (!t?.trim()) return null; const v = await validateContent(t, { allowTrivial: true }); return v.ok ? null : v.categories ? v.reason : `⚖️ العنوان مرفوض — الإمبراطورية ضد التفاهة، اختر عنواناً يليق بعملك\n${v.reason}`; }
export async function refuseUsername(t) {
  if (!t?.trim()) return null;
  { const cats = classify(t); if (cats.size) return refusalMessage(cats); }
  const m = await moderateText(t, { allowTrivial: true });
  return m.ok ? null : 'اسم المستخدم رفضه فلتر المحتوى — اختر اسماً آخر | Nom rejeté par le filtre';
}
