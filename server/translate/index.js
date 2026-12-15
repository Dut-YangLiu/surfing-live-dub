import { TARGET_LANGUAGES } from '../config.js';

function parseHotwords(raw) {
  if (!raw || !raw.trim()) return [];
  return raw
    .split(/[\n,;，；]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((entry) => {
      const m = entry.split(/\s*(?:=|->|=>|：|:)\s*/);
      if (m.length >= 2) {
        return { term: m[0].trim(), target: m.slice(1).join('=').trim() };
      }
      return { term: entry, target: '' };
    });
}

function getTargetLanguageName(targetLangCode) {
  const found = TARGET_LANGUAGES.find((l) => l.code === targetLangCode);
  return found ? `${found.label} (${found.code})` : targetLangCode;
}

function getGoogleLangCode(code) {
  if (!code || code === 'auto') return 'auto';
  if (code === 'zh-CN' || code === 'zh') return 'zh-CN';
  if (code === 'zh-TW') return 'zh-TW';
  return code.split('-')[0];
}

async function translateFreeGoogle(text, sourceLang, targetLang, hotwords) {
  const sl = getGoogleLangCode(sourceLang);
  const tl = getGoogleLangCode(targetLang);

  // Apply explicit glossary replacements if provided as A=B
  let preText = text;
  const placeholders = [];
  for (const hw of hotwords) {
    if (hw.term && hw.target) {
      const escaped = hw.term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const regex = new RegExp(escaped, 'gi');
      if (regex.test(preText)) {
        const token = `__TERM${placeholders.length}__`;
        placeholders.push({ token, target: hw.target });
        preText = preText.replace(regex, token);
      }
    }
  }

  const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${encodeURIComponent(sl)}&tl=${encodeURIComponent(tl)}&dt=t&q=${encodeURIComponent(preText)}`;
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    let translated = Array.isArray(data?.[0])
      ? data[0].map((seg) => (Array.isArray(seg) ? seg[0] : '')).join('')
      : '';
    for (const p of placeholders) {
      translated = translated.replaceAll(p.token, p.target);
    }
    return translated.trim();
  } catch (err) {
    // Fallback to MyMemory free endpoint
    const pair = `${sl === 'auto' ? 'en' : sl}|${tl}`;
    const fbUrl = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(preText)}&langpair=${encodeURIComponent(pair)}`;
    const fbRes = await fetch(fbUrl, { signal: AbortSignal.timeout(8000) });
    if (!fbRes.ok) {
      throw new Error(`Free translation failed: ${err.message}; fallback HTTP ${fbRes.status}`);
    }
    const fbData = await fbRes.json();
    let translated = fbData?.responseData?.translatedText || '';
    for (const p of placeholders) {
      translated = translated.replaceAll(p.token, p.target);
    }
    return translated.trim();
  }
}

async function translateOpenAICompatible(text, sourceLang, targetLang, cfg, hotwords) {
  const baseUrl = (cfg.baseUrl || 'https://api.deepseek.com/v1').replace(/\/+$/, '');
  const apiKey = cfg.apiKey || '';
  const model = cfg.model || 'deepseek-chat';

  const glossaryBlock = hotwords.length
    ? `\nTerminology / Hotwords (prefer these translations):\n${hotwords
        .map((h) => (h.target ? `- ${h.term} => ${h.target}` : `- ${h.term}`))
        .join('\n')}`
    : '';

  const systemPrompt = [
    `You are a real-time simultaneous interpreter for video dubbing.`,
    `Translate the user's speech segment naturally, concisely, and idiomatically into ${getTargetLanguageName(targetLang)}.`,
    sourceLang && sourceLang !== 'auto' ? `Source language hint: ${sourceLang}.` : '',
    `Rules: Output ONLY the translated spoken text. No quotes, no explanations, no prefixes. Keep phrasing natural for voice-over playback.`,
    glossaryBlock,
  ]
    .filter(Boolean)
    .join('\n');

  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  const res = await fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model,
      temperature: 0.2,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: text },
      ],
    }),
    signal: AbortSignal.timeout(15000),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`LLM translation failed (${res.status}): ${body.slice(0, 200)}`);
  }

  const data = await res.json();
  return (data?.choices?.[0]?.message?.content || '').trim();
}

export async function translateText(text, config) {
  const cleaned = (text || '').trim();
  if (!cleaned) return '';

  const hotwords = parseHotwords(config.translator?.hotwords || '');
  const provider = config.translator?.provider || 'free-google';

  if (provider === 'openai-compatible') {
    return translateOpenAICompatible(
      cleaned,
      config.sourceLang,
      config.targetLang,
      config.translator,
      hotwords
    );
  }

  return translateFreeGoogle(cleaned, config.sourceLang, config.targetLang, hotwords);
}
