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

const BLOCKED_KEYWORDS = [
  'fuck', 'shit', 'bitch', 'nigger', 'faggot', 'cunt', 'whore', 'slut',
  'terrorist', 'kill yourself', 'kys', 'rape', 'pedophile', 'nazi',
  'sex tape', 'porn', 'onlyfans', 'nude', 'naked',
  'كلب', 'عاهرة', 'شرموطة', 'منيوك', 'كس', 'زب', 'طيز', 'حقير', 'ابن الشرموطة',
  'putain', 'salope', 'enculé', 'connard', 'merde', 'va te faire',
];

// Arabic keywords match whole words only ("كس" blocks "كس" but not "كسب", "كسبت", "زبدة"). Arabic glues small
// prefixes onto a word (ال، و، ف، ب، ل، ك), so "الكس" and "بكس" still count as "كس". Latin keywords keep substring matching.
const ARABIC = /[\u0600-\u06FF]/;
const AR_PREFIXES = ['ال', 'و', 'ف', 'ب', 'ل', 'ك'];
const arTokens = (text) => String(text).replace(/[\u064B-\u065F\u0670\u0640]/g, '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
function arForms(tok) {   // the word itself plus the word with up to two glued prefixes removed
  const out = new Set([tok]);
  let frontier = [tok];
  for (let i = 0; i < 2; i++) {
    const next = [];
    for (const t of frontier) for (const p of AR_PREFIXES) if (t.startsWith(p) && t.length > p.length) { out.add(t.slice(p.length)); next.push(t.slice(p.length)); }
    frontier = next;
  }
  return out;
}
function hasArabicWord(tokens, kw) {
  const k = arTokens(kw);
  for (let i = 0; i + k.length <= tokens.length; i++) {
    if (!arForms(tokens[i]).has(k[0])) continue;
    if (k.slice(1).every((w, j) => tokens[i + 1 + j] === w)) return true;
  }
  return false;
}
export function hasBlockedKeyword(text) {
  const lower = String(text).toLowerCase();
  const tokens = arTokens(text);
  return BLOCKED_KEYWORDS.some((kw) => ARABIC.test(kw) ? hasArabicWord(tokens, kw) : lower.includes(kw));
}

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
      const cats = Object.entries(result.categories).filter(([, v]) => v).map(([k]) => k).join(', ');
      return { ok: false, reason: `Blocked by content guardian: ${cats}` };
    }
    return { ok: true };
  } catch { return { ok: true }; }   // fail open, as in the parent
}

export async function validateContent(text, options) {
  if (!text?.trim()) return { ok: false, reason: 'Content cannot be empty.' };
  if (hasBlockedKeyword(text)) return { ok: false, reason: 'Prohibited content detected by the Empire Guardian.' };
  return moderateText(text, options);
}

// Several fields at once (empty ones are skipped); returns the parent's reason string, or null when everything passes.
export async function firstRefusal(texts, options) {
  for (const t of texts) { if (typeof t === 'string' && t.trim()) { const v = await validateContent(t, options); if (!v.ok) return v.reason; } }
  return null;
}
// Parent wording for titles and usernames (routes/empire-media.ts, routes/auth.ts), followed by the exact reason.
export async function refuseTitle(t) { if (!t?.trim()) return null; const v = await validateContent(t, { allowTrivial: true }); return v.ok ? null : `⚖️ العنوان مرفوض — الإمبراطورية ضد التفاهة، اختر عنواناً يليق بعملك\n${v.reason}`; }
export async function refuseUsername(t) {
  if (!t?.trim()) return null;
  if (hasBlockedKeyword(t)) return 'اسم المستخدم يحتوي على كلمات ممنوعة — Nom d\'utilisateur interdit';
  const m = await moderateText(t, { allowTrivial: true });
  return m.ok ? null : 'اسم المستخدم رفضه فلتر المحتوى — اختر اسماً آخر | Nom rejeté par le filtre';
}
