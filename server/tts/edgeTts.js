import { MsEdgeTTS, OUTPUT_FORMAT } from 'msedge-tts';

const VOICES_LIST_URL =
  'https://speech.platform.bing.com/consumer/speech/synthesize/readaloud/voices/list?trustedclienttoken=6A5AA1D4EAFF4E9FB37E23D68491D6F4';

const FALLBACK_VOICES = [
  { shortName: 'zh-CN-XiaoxiaoNeural', locale: 'zh-CN', gender: 'Female', label: '晓晓 (温柔女声 · 普通话)' },
  { shortName: 'zh-CN-YunxiNeural', locale: 'zh-CN', gender: 'Male', label: '云希 (自然男声 · 普通话)' },
  { shortName: 'zh-CN-YunjianNeural', locale: 'zh-CN', gender: 'Male', label: '云健 (解说男声 · 普通话)' },
  { shortName: 'zh-CN-XiaoyiNeural', locale: 'zh-CN', gender: 'Female', label: '晓伊 (活泼女声 · 普通话)' },
  { shortName: 'zh-CN-YunyangNeural', locale: 'zh-CN', gender: 'Male', label: '云扬 (新闻男声 · 普通话)' },
  { shortName: 'zh-CN-liaoning-XiaobeiNeural', locale: 'zh-CN', gender: 'Female', label: '晓北 (东北话女声)' },
  { shortName: 'zh-TW-HsiaoChenNeural', locale: 'zh-TW', gender: 'Female', label: '曉臻 (女聲 · 繁體)' },
  { shortName: 'zh-TW-YunJheNeural', locale: 'zh-TW', gender: 'Male', label: '雲哲 (男聲 · 繁體)' },
  { shortName: 'en-US-JennyNeural', locale: 'en-US', gender: 'Female', label: 'Jenny (Natural Female · US)' },
  { shortName: 'en-US-GuyNeural', locale: 'en-US', gender: 'Male', label: 'Guy (Natural Male · US)' },
  { shortName: 'en-US-AriaNeural', locale: 'en-US', gender: 'Female', label: 'Aria (Expressive Female · US)' },
  { shortName: 'en-US-AndrewMultilingualNeural', locale: 'en-US', gender: 'Male', label: 'Andrew (Multilingual Male · US)' },
  { shortName: 'en-GB-SoniaNeural', locale: 'en-GB', gender: 'Female', label: 'Sonia (Female · UK)' },
  { shortName: 'en-GB-RyanNeural', locale: 'en-GB', gender: 'Male', label: 'Ryan (Male · UK)' },
  { shortName: 'ja-JP-NanamiNeural', locale: 'ja-JP', gender: 'Female', label: 'Nanami (女声 · 日本語)' },
  { shortName: 'ja-JP-KeitaNeural', locale: 'ja-JP', gender: 'Male', label: 'Keita (男声 · 日本語)' },
  { shortName: 'ko-KR-SunHiNeural', locale: 'ko-KR', gender: 'Female', label: 'SunHi (女声 · 한국어)' },
  { shortName: 'ko-KR-InJoonNeural', locale: 'ko-KR', gender: 'Male', label: 'InJoon (男声 · 한국어)' },
  { shortName: 'fr-FR-DeniseNeural', locale: 'fr-FR', gender: 'Female', label: 'Denise (Female · Français)' },
  { shortName: 'fr-FR-HenriNeural', locale: 'fr-FR', gender: 'Male', label: 'Henri (Male · Français)' },
  { shortName: 'de-DE-KatjaNeural', locale: 'de-DE', gender: 'Female', label: 'Katja (Female · Deutsch)' },
  { shortName: 'de-DE-ConradNeural', locale: 'de-DE', gender: 'Male', label: 'Conrad (Male · Deutsch)' },
  { shortName: 'es-ES-ElviraNeural', locale: 'es-ES', gender: 'Female', label: 'Elvira (Female · Español)' },
  { shortName: 'es-ES-AlvaroNeural', locale: 'es-ES', gender: 'Male', label: 'Alvaro (Male · Español)' },
  { shortName: 'ru-RU-SvetlanaNeural', locale: 'ru-RU', gender: 'Female', label: 'Svetlana (Female · Русский)' },
  { shortName: 'ru-RU-DmitryNeural', locale: 'ru-RU', gender: 'Male', label: 'Dmitry (Male · Русский)' },
  { shortName: 'pt-BR-FranciscaNeural', locale: 'pt-BR', gender: 'Female', label: 'Francisca (Female · Português)' },
  { shortName: 'ar-SA-ZariyahNeural', locale: 'ar-SA', gender: 'Female', label: 'Zariyah (Female · العربية)' },
];

let cachedVoices = null;
let cacheTime = 0;

export async function listEdgeVoices(localeFilter = '') {
  const now = Date.now();
  if (!cachedVoices || now - cacheTime > 3600_000) {
    try {
      const res = await fetch(VOICES_LIST_URL, { signal: AbortSignal.timeout(8000) });
      if (res.ok) {
        const raw = await res.json();
        cachedVoices = raw.map((v) => ({
          shortName: v.ShortName,
          locale: v.Locale,
          gender: v.Gender,
          label: `${v.ShortName.split('-').slice(2).join('-').replace(/Neural$/, '')} (${v.Gender === 'Female' ? '女声' : '男声'} · ${v.Locale})`,
        }));
        cacheTime = now;
      }
    } catch {
      // Fall back to curated defaults
    }
  }

  const source = cachedVoices && cachedVoices.length > 0 ? cachedVoices : FALLBACK_VOICES;
  if (!localeFilter) return source;
  const prefix = localeFilter.toLowerCase();
  const exact = source.filter((v) => v.locale.toLowerCase() === prefix);
  if (exact.length > 0) return exact;
  const baseLang = prefix.split('-')[0];
  return source.filter((v) => v.locale.toLowerCase().startsWith(baseLang));
}

export async function synthesizeEdgeTts(text, options = {}) {
  const voice = options.voice || 'zh-CN-XiaoxiaoNeural';
  const rate = options.rate || '+10%';
  const pitch = options.pitch || '+0Hz';

  const tts = new MsEdgeTTS();
  await tts.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);

  const { audioStream } = tts.toStream(text, { rate, pitch });
  const chunks = [];
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Edge-TTS synthesis timeout')), 15000);
    audioStream.on('data', (chunk) => chunks.push(chunk));
    audioStream.on('end', () => {
      clearTimeout(timer);
      resolve();
    });
    audioStream.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });

  const audioBuffer = Buffer.concat(chunks);
  if (!audioBuffer.length) {
    throw new Error('Edge-TTS returned empty audio');
  }
  return { audioBuffer, mimeType: 'audio/mpeg' };
}
