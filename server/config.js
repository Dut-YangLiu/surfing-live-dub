import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(__dirname, '..');
export const DATA_DIR = path.join(ROOT_DIR, 'data');
export const VOICES_DIR = path.join(DATA_DIR, 'voices');
export const CONFIG_PATH = path.join(DATA_DIR, 'config.json');
export const VOICES_META_PATH = path.join(VOICES_DIR, 'voices.json');

export const TARGET_LANGUAGES = [
  { code: 'zh-CN', label: '中文（简体）', short: 'zh', defaultVoice: 'zh-CN-XiaoxiaoNeural' },
  { code: 'zh-TW', label: '中文（繁體）', short: 'zh-TW', defaultVoice: 'zh-TW-HsiaoChenNeural' },
  { code: 'en-US', label: 'English (US)', short: 'en', defaultVoice: 'en-US-JennyNeural' },
  { code: 'en-GB', label: 'English (UK)', short: 'en', defaultVoice: 'en-GB-SoniaNeural' },
  { code: 'ja-JP', label: '日本語', short: 'ja', defaultVoice: 'ja-JP-NanamiNeural' },
  { code: 'ko-KR', label: '한국어', short: 'ko', defaultVoice: 'ko-KR-SunHiNeural' },
  { code: 'fr-FR', label: 'Français', short: 'fr', defaultVoice: 'fr-FR-DeniseNeural' },
  { code: 'de-DE', label: 'Deutsch', short: 'de', defaultVoice: 'de-DE-KatjaNeural' },
  { code: 'es-ES', label: 'Español', short: 'es', defaultVoice: 'es-ES-ElviraNeural' },
  { code: 'ru-RU', label: 'Русский', short: 'ru', defaultVoice: 'ru-RU-SvetlanaNeural' },
  { code: 'pt-BR', label: 'Português (Brasil)', short: 'pt', defaultVoice: 'pt-BR-FranciscaNeural' },
  { code: 'ar-SA', label: 'العربية', short: 'ar', defaultVoice: 'ar-SA-ZariyahNeural' },
];

export const SOURCE_LANGUAGES = [
  { code: 'auto', label: '自动检测 (Auto)' },
  { code: 'en', label: '英语 (English)' },
  { code: 'ja', label: '日语 (日本語)' },
  { code: 'ko', label: '韩语 (한국어)' },
  { code: 'zh', label: '中文 (Chinese)' },
  { code: 'fr', label: '法语 (Français)' },
  { code: 'de', label: '德语 (Deutsch)' },
  { code: 'es', label: '西班牙语 (Español)' },
  { code: 'ru', label: '俄语 (Русский)' },
  { code: 'pt', label: '葡萄牙语 (Português)' },
];

export const DEFAULT_CONFIG = {
  mode: 'pipeline', // 'pipeline' (Free local/modular) | 'gemini-live' (Google Gemini 4 Live Translate)
  sourceLang: 'auto',
  targetLang: 'zh-CN',
  geminiLive: {
    apiKey: '',
    model: 'gemini-4-live-translate',
    voiceMode: 'replicate', // 'replicate' (preserve original speaker voice) | 'preset'
    presetVoice: 'Puck',
    echoTargetLanguage: false,
  },
  asr: {
    provider: 'local-whisper', // 'local-whisper' | 'groq' | 'openai-compatible'
    localModel: 'Xenova/whisper-base',
    hfMirror: '',
    apiKey: '',
    baseUrl: 'https://api.groq.com/openai/v1',
    model: 'whisper-large-v3-turbo',
  },
  translator: {
    provider: 'free-google', // 'free-google' | 'openai-compatible'
    apiKey: '',
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-chat',
    hotwords: '',
  },
  tts: {
    provider: 'edge-tts', // 'edge-tts' | 'siliconflow-cosyvoice' | 'custom-clone' | 'elevenlabs' | 'openai-tts' | 'mac-say'
    voice: 'zh-CN-XiaoxiaoNeural',
    rate: '+10%',
    pitch: '+0Hz',
    clonedVoiceId: '',
    apiKey: '',
    baseUrl: 'https://api.siliconflow.cn/v1',
    model: 'FunAudioLLM/CosyVoice2-0.5B',
    customCloneUrl: 'http://127.0.0.1:9880/tts',
    customCloneMode: 'gpt-sovits', // 'gpt-sovits' | 'cosyvoice' | 'fish-speech'
  },
  audio: {
    originalVolume: 0.2,
    dubVolume: 1.0,
    autoDucking: true,
    duckLevel: 0.1,
    playbackDelay: '1s', // 'instant' | '1s' | '2s'
    catchupSpeed: true,
  },
  subtitle: {
    enabled: true,
    bilingual: true,
    fontSize: 18,
    opacity: 0.84,
  },
};

function ensureDirs() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(VOICES_DIR, { recursive: true });
}

function deepMerge(base, patch) {
  if (!patch || typeof patch !== 'object') return structuredClone(base);
  const out = structuredClone(base);
  for (const [key, val] of Object.entries(patch)) {
    if (val && typeof val === 'object' && !Array.isArray(val) && out[key] && typeof out[key] === 'object') {
      out[key] = deepMerge(out[key], val);
    } else if (val !== undefined) {
      out[key] = val;
    }
  }
  return out;
}

let cachedConfig = null;

export function loadConfig() {
  ensureDirs();
  if (cachedConfig) return cachedConfig;
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
      cachedConfig = deepMerge(DEFAULT_CONFIG, raw);
      return cachedConfig;
    }
  } catch (err) {
    console.warn('[config] Failed to parse config.json, using defaults:', err.message);
  }
  cachedConfig = structuredClone(DEFAULT_CONFIG);
  saveConfig(cachedConfig);
  return cachedConfig;
}

export function saveConfig(patch) {
  ensureDirs();
  const current = cachedConfig || loadConfig();
  cachedConfig = deepMerge(current, patch);
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cachedConfig, null, 2), 'utf8');
  return cachedConfig;
}
