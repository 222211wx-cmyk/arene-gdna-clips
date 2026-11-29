// Content guardian, ported from GDNA-Arena (api-server/src/lib/moderate.ts): runs AFTER upload, on the text and the cover image.
// Nothing is refused for its technical type or size; only content that is vulgar, hateful, sexual or empty-of-meaning, always with a reason that teaches.
const BLOCKED_LATIN = ['fuck', 'shit', 'bitch', 'nigger', 'nigga', 'faggot', 'cunt', 'whore', 'slut', 'terrorist', 'kill yourself', 'kys', 'rape', 'pedophile', 'nazi', 'sex tape', 'porn', 'onlyfans', 'nude', 'naked', 'putain', 'salope', 'enculé', 'connard', 'va te faire', 'nique ta', 'ntm', 'fdp'];
// short Arabic words are matched as whole words only ("كس" must not hit "كسب")
const VIOLENCE = ['behead', 'gore', 'massacre', 'bomb threat', 'je vais te tuer', 'je vais le tuer', 'kill them all', 'سأقتلك', 'سأذبحك', 'ذبح', 'مجزرة'];
const BLOCKED_AR = ['كلب', 'عاهرة', 'شرموطة', 'منيوك', 'كس', 'زب', 'طيز', 'حقير', 'قحبة', 'زامل', 'ابن الشرموطة', 'ابن الكلب', 'نيك', 'سكس'];
const TRIVIAL = [/^(lol|lmao|haha|hehe|ok|yes|no|wow|omg|nice|good|cool|test|hi|hello|hey|yo|k|kk|aaa+)\.?[!?]*$/i, /^(.)\1{4,}$/, /^[^\p{L}\p{N}]+$/u];
const MEME = /\b(meme|bruh|sigma|amogus|among us|skill issue|rent free|touch grass)\b|😂{3,}|💀{2,}|🤣{3,}/i;
const norm = (t) => String(t).toLowerCase().normalize('NFC').replace(/[\u064B-\u0652\u0640]/g, '');
const words = (t) => norm(t).split(/[^\p{L}\p{N}]+/u).filter(Boolean);
const REASON = {
  blocked: 'Ce contenu est refusé car il contient un langage vulgaire, haineux ou contraire à la pudeur. Arena est dédiée à l’éducation, au sport, à la science, à l’art, au business et au débat respectueux. Que faire : retirez les mots choquants dans le titre, la description ou le commentaire, puis réessayez.\nهاد المحتوى تمنع حيت فيه ألفاظ نابية أو مسيئة أو مخلة بالحياء. شنو تدير: حيّد الكلمات المسيئة من العنوان أو الوصف وعاود.',
  violence: 'Ce contenu est refusé car il contient de la violence ou des menaces. Que faire : décrivez votre clip sans appel à la violence, ou publiez un autre contenu.\nهاد المحتوى تمنع حيت فيه عنف أو تهديد. شنو تدير: عاود صياغة الوصف بلا عنف أو انشر محتوى آخر.',
  trivial: 'Ce contenu est refusé car il est trop vide (« lol », « test », symboles seuls…). Que faire : écrivez une phrase qui dit ce que montre votre clip.\nهاد المحتوى تمنع حيت تافه وخاوي. شنو تدير: كتب جملة كتشرح شنو كيقدم المقطع.',
  meme: 'Ce contenu est refusé car c’est du meme/spam, hors de la ligne d’Arena. Que faire : proposez quelque chose d’utile ou d’inspirant.\nهاد المحتوى تمنع حيت تافه (ميم/سبام) وماشي ديال Arena. شنو تدير: قدّم شي حاجة مفيدة أو ملهمة.',
  ai: 'Ce contenu est refusé car le filtre de sécurité l’a jugé inapproprié (violence, contenu sexuel, haine ou harcèlement). Que faire : choisissez une autre image ou un autre texte, respectueux.\nهاد المحتوى تمنع حيت اعتبره نظام الأمان غير لائق. شنو تدير: بدّل الصورة أو النص بشي حاجة محترمة.',
};
function local(text, { allowTrivial = false } = {}) {
  const t = String(text || '').trim(); if (!t) return null;
  const n = norm(t), w = new Set(words(t));
  if (BLOCKED_LATIN.some((k) => (k.includes(' ') || k.length > 4 ? n.includes(k) : w.has(k))) || BLOCKED_AR.some((k) => (k.includes(' ') ? n.includes(k) : w.has(k)))) return REASON.blocked;
  if (VIOLENCE.some((k) => n.includes(k))) return REASON.violence;
  if (!allowTrivial && TRIVIAL.some((p) => p.test(t))) return REASON.trivial;
  if (MEME.test(t)) return REASON.meme;
  return null;
}
const key = () => process.env.AI_API_KEY, base = () => process.env.AI_BASE_URL || 'https://api.openai.com/v1';
async function remote(input) {   // OpenAI moderation (text and/or image) when AI_API_KEY is set; fails open on any error
  if (!key() || !/openai\.com/.test(base())) return null;
  try {
    const r = await fetch(`${base()}/moderations`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key()}` }, body: JSON.stringify({ model: 'omni-moderation-latest', input }), signal: AbortSignal.timeout(8000) });
    if (!r.ok) return null; const j = await r.json();
    return j.results?.some((x) => x.flagged) ? REASON.ai : null;
  } catch { return null; }
}
// returns a teaching message, or null when the content may be published
export async function checkTexts(texts, opt) {
  const list = texts.filter((x) => typeof x === 'string' && x.trim());
  for (const t of list) { const m = local(t, opt); if (m) return m; }
  return list.length ? remote(list.join('\n').slice(0, 4000)) : null;
}
export const checkImage = async (dataUrl) => (dataUrl ? remote([{ type: 'image_url', image_url: { url: dataUrl } }]) : null);
