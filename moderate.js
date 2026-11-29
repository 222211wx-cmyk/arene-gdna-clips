// Content guardian, ported from GDNA-Arena (api-server/src/lib/moderate.ts): runs AFTER upload, on the text and the cover image.
// Nothing is refused for its technical type or size; only content that is vulgar, hateful, sexual or empty-of-meaning, always with a reason that teaches.
const BLOCKED_LATIN = ['fuck', 'shit', 'bitch', 'nigger', 'nigga', 'faggot', 'cunt', 'whore', 'slut', 'terrorist', 'kill yourself', 'kys', 'rape', 'pedophile', 'nazi', 'sex tape', 'porn', 'onlyfans', 'nude', 'naked', 'putain', 'salope', 'enculé', 'connard', 'va te faire', 'nique ta', 'ntm', 'fdp'];
// short Arabic words are matched as whole words only ("كس" must not hit "كسب")
const BLOCKED_AR = ['كلب', 'عاهرة', 'شرموطة', 'منيوك', 'كس', 'زب', 'طيز', 'حقير', 'قحبة', 'زامل', 'ابن الشرموطة', 'ابن الكلب', 'نيك', 'سكس'];
const TRIVIAL = [/^(lol|lmao|haha|hehe|ok|yes|no|wow|omg|nice|good|cool|test|hi|hello|hey|yo|k|kk|aaa+)\.?[!?]*$/i, /^(.)\1{4,}$/, /^[^\p{L}\p{N}]+$/u];
const MEME = /\b(meme|bruh|sigma|amogus|among us|skill issue|rent free|touch grass)\b|😂{3,}|💀{2,}|🤣{3,}/i;
const norm = (t) => String(t).toLowerCase().normalize('NFC').replace(/[\u064B-\u0652\u0640]/g, '');
const words = (t) => norm(t).split(/[^\p{L}\p{N}]+/u).filter(Boolean);
const REASON = {
  blocked: 'Votre contenu contient un langage vulgaire, haineux ou sexuel. Cette plateforme valorise l’éducation, le sport, la science, l’art, le business et le débat respectueux : reformulez sans insulte ni contenu choquant.\nمحتواك يتضمن ألفاظاً نابية أو مسيئة أو مخلة. المنصة للمحتوى النافع والمحترم، أعد الصياغة بلا إساءة.',
  trivial: 'Ce texte est trop vide pour être publié (« lol », « test », symboles seuls…). Dites en une phrase ce que montre votre clip.\nالنص فارغ المعنى. اكتب جملة تشرح ما يقدمه المقطع.',
  meme: 'Les contenus meme/spam ne sont pas acceptés ici : proposez quelque chose d’utile ou d’inspirant à la communauté.\nمحتوى السخرية والمزاح التافه غير مقبول هنا، قدّم ما هو مفيد للمجتمع.',
  ai: 'Ce contenu a été signalé comme inapproprié par le filtre de sécurité (violence, contenu sexuel, haine ou harcèlement). Publiez un contenu respectueux.\nصنّفه نظام الأمان على أنه غير لائق (عنف، إباحية، كراهية أو تحرش).',
};
function local(text, { allowTrivial = false } = {}) {
  const t = String(text || '').trim(); if (!t) return null;
  const n = norm(t), w = new Set(words(t));
  if (BLOCKED_LATIN.some((k) => (k.includes(' ') || k.length > 4 ? n.includes(k) : w.has(k))) || BLOCKED_AR.some((k) => (k.includes(' ') ? n.includes(k) : w.has(k)))) return REASON.blocked;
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
