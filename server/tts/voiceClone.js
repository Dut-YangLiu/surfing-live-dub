import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { VOICES_DIR, VOICES_META_PATH } from '../config.js';

function ensureVoicesStore() {
  fs.mkdirSync(VOICES_DIR, { recursive: true });
  if (!fs.existsSync(VOICES_META_PATH)) {
    fs.writeFileSync(VOICES_META_PATH, '[]', 'utf8');
  }
}

export function listClonedVoices() {
  ensureVoicesStore();
  try {
    const raw = JSON.parse(fs.readFileSync(VOICES_META_PATH, 'utf8'));
    return Array.isArray(raw) ? raw : [];
  } catch {
    return [];
  }
}

function saveVoicesMeta(list) {
  ensureVoicesStore();
  fs.writeFileSync(VOICES_META_PATH, JSON.stringify(list, null, 2), 'utf8');
}

export function saveClonedVoice({ name, audioBuffer, ext = 'wav', refText = '', language = 'zh', source = 'upload' }) {
  ensureVoicesStore();
  const id = `voice_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
  const cleanExt = ext.replace(/[^a-z0-9]/gi, '').toLowerCase() || 'wav';
  const fileName = `${id}.${cleanExt}`;
  const filePath = path.join(VOICES_DIR, fileName);
  fs.writeFileSync(filePath, audioBuffer);

  const entry = {
    id,
    name: (name || '自定义人声').trim(),
    fileName,
    ext: cleanExt,
    refText: (refText || '').trim(),
    language: language || 'zh',
    source,
    sizeBytes: audioBuffer.length,
    createdAt: new Date().toISOString(),
    remoteIds: {},
  };

  const list = listClonedVoices();
  list.unshift(entry);
  saveVoicesMeta(list);
  return entry;
}

export function updateClonedVoiceMeta(id, patch) {
  const list = listClonedVoices();
  const idx = list.findIndex((v) => v.id === id);
  if (idx < 0) return null;
  list[idx] = {
    ...list[idx],
    ...patch,
    remoteIds: { ...(list[idx].remoteIds || {}), ...(patch.remoteIds || {}) },
  };
  saveVoicesMeta(list);
  return list[idx];
}

export function deleteClonedVoice(id) {
  const list = listClonedVoices();
  const found = list.find((v) => v.id === id);
  if (!found) return false;
  const filePath = path.join(VOICES_DIR, found.fileName);
  if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  saveVoicesMeta(list.filter((v) => v.id !== id));
  return true;
}

export function getClonedVoiceAudio(id) {
  const list = listClonedVoices();
  const meta = list.find((v) => v.id === id);
  if (!meta) return null;
  const filePath = path.join(VOICES_DIR, meta.fileName);
  if (!fs.existsSync(filePath)) return null;
  const buffer = fs.readFileSync(filePath);
  const mimeType = meta.ext === 'mp3' ? 'audio/mpeg' : meta.ext === 'ogg' ? 'audio/ogg' : 'audio/wav';
  return { meta, filePath, buffer, mimeType };
}

/**
 * SiliconFlow CosyVoice2 zero-shot voice cloning:
 * 1) Upload reference audio to /v1/uploads/audio/voice (cached per voice ID)
 * 2) Synthesize via /v1/audio/speech
 */
async function synthesizeSiliconFlowCosyVoice(text, ttsCfg) {
  const apiKey = ttsCfg.apiKey;
  if (!apiKey) throw new Error('请先在设置中填写硅基流动 (SiliconFlow) API Key');
  const baseUrl = (ttsCfg.baseUrl || 'https://api.siliconflow.cn/v1').replace(/\/+$/, '');
  const model = ttsCfg.model || 'FunAudioLLM/CosyVoice2-0.5B';

  const voiceData = getClonedVoiceAudio(ttsCfg.clonedVoiceId);
  if (!voiceData) throw new Error('请先选择或上传一段 5–10 秒的参考人声音频');

  let remoteUri = voiceData.meta.remoteIds?.siliconflow;
  if (!remoteUri) {
    const form = new FormData();
    form.append('model', model);
    form.append('customName', voiceData.meta.id.replace(/[^a-zA-Z0-9_-]/g, '_'));
    form.append('text', voiceData.meta.refText || '这是一段用于音色克隆的参考语音样本。');
    form.append('file', new Blob([voiceData.buffer], { type: voiceData.mimeType }), voiceData.meta.fileName);

    const upRes = await fetch(`${baseUrl}/uploads/audio/voice`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}` },
      body: form,
      signal: AbortSignal.timeout(30000),
    });
    if (!upRes.ok) {
      const errText = await upRes.text().catch(() => '');
      throw new Error(`硅基流动上传参考音色失败 (${upRes.status}): ${errText.slice(0, 200)}`);
    }
    const upJson = await upRes.json();
    remoteUri = upJson.uri;
    if (!remoteUri) throw new Error('硅基流动未返回参考音色 URI');
    updateClonedVoiceMeta(voiceData.meta.id, { remoteIds: { siliconflow: remoteUri } });
  }

  const res = await fetch(`${baseUrl}/audio/speech`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model,
      input: text,
      voice: remoteUri,
      response_format: 'mp3',
    }),
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`硅基流动音色克隆合成失败 (${res.status}): ${errText.slice(0, 200)}`);
  }
  const audioBuffer = Buffer.from(await res.arrayBuffer());
  return { audioBuffer, mimeType: 'audio/mpeg' };
}

/**
 * ElevenLabs Instant Voice Cloning:
 * 1) Create cloned voice once via /v1/voices/add (cached)
 * 2) Synthesize via /v1/text-to-speech/{voice_id}
 */
async function synthesizeElevenLabs(text, ttsCfg) {
  const apiKey = ttsCfg.apiKey;
  if (!apiKey) throw new Error('请先填写 ElevenLabs API Key');

  const voiceData = getClonedVoiceAudio(ttsCfg.clonedVoiceId);
  if (!voiceData) throw new Error('请先选择或上传一段参考人声音频');

  let voiceId = voiceData.meta.remoteIds?.elevenlabs;
  if (!voiceId) {
    const form = new FormData();
    form.append('name', `Surfing-${voiceData.meta.name}`);
    form.append('files', new Blob([voiceData.buffer], { type: voiceData.mimeType }), voiceData.meta.fileName);

    const addRes = await fetch('https://api.elevenlabs.io/v1/voices/add', {
      method: 'POST',
      headers: { 'xi-api-key': apiKey },
      body: form,
      signal: AbortSignal.timeout(30000),
    });
    if (!addRes.ok) {
      const errText = await addRes.text().catch(() => '');
      throw new Error(`ElevenLabs 创建克隆音色失败 (${addRes.status}): ${errText.slice(0, 200)}`);
    }
    const addJson = await addRes.json();
    voiceId = addJson.voice_id;
    updateClonedVoiceMeta(voiceData.meta.id, { remoteIds: { elevenlabs: voiceId } });
  }

  const res = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${voiceId}`, {
    method: 'POST',
    headers: {
      'xi-api-key': apiKey,
      'Content-Type': 'application/json',
      Accept: 'audio/mpeg',
    },
    body: JSON.stringify({
      text,
      model_id: ttsCfg.model || 'eleven_multilingual_v2',
    }),
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`ElevenLabs 合成失败 (${res.status}): ${errText.slice(0, 200)}`);
  }
  return { audioBuffer: Buffer.from(await res.arrayBuffer()), mimeType: 'audio/mpeg' };
}

/**
 * Self-hosted open-source voice cloning servers:
 * - GPT-SoVITS v2/v3 (/tts)
 * - CosyVoice FastAPI (/inference_zero_shot)
 * - Fish Speech (/v1/tts)
 */
async function synthesizeCustomClone(text, config) {
  const ttsCfg = config.tts;
  const url = (ttsCfg.customCloneUrl || 'http://127.0.0.1:9880/tts').trim();
  const mode = ttsCfg.customCloneMode || 'gpt-sovits';
  const voiceData = getClonedVoiceAudio(ttsCfg.clonedVoiceId);
  if (!voiceData) throw new Error('请先在“音色模仿”中选择或上传一段 5–10 秒参考音频');

  const shortTargetLang = (config.targetLang || 'zh-CN').split('-')[0];

  if (mode === 'cosyvoice') {
    const form = new FormData();
    form.append('tts_text', text);
    form.append('prompt_text', voiceData.meta.refText || '');
    form.append('prompt_wav', new Blob([voiceData.buffer], { type: voiceData.mimeType }), voiceData.meta.fileName);
    const res = await fetch(url, { method: 'POST', body: form, signal: AbortSignal.timeout(30000) });
    if (!res.ok) throw new Error(`CosyVoice 接口错误 (${res.status}): ${(await res.text()).slice(0, 200)}`);
    return { audioBuffer: Buffer.from(await res.arrayBuffer()), mimeType: res.headers.get('content-type') || 'audio/wav' };
  }

  if (mode === 'fish-speech') {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(ttsCfg.apiKey ? { Authorization: `Bearer ${ttsCfg.apiKey}` } : {}),
      },
      body: JSON.stringify({
        text,
        format: 'wav',
        references: [
          {
            audio: voiceData.buffer.toString('base64'),
            text: voiceData.meta.refText || '',
          },
        ],
      }),
      signal: AbortSignal.timeout(30000),
    });
    if (!res.ok) throw new Error(`Fish Speech 接口错误 (${res.status}): ${(await res.text()).slice(0, 200)}`);
    return { audioBuffer: Buffer.from(await res.arrayBuffer()), mimeType: 'audio/wav' };
  }

  // Default: GPT-SoVITS v2/v3 API (POST /tts)
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      text,
      text_lang: shortTargetLang,
      ref_audio_path: voiceData.filePath,
      prompt_text: voiceData.meta.refText || '',
      prompt_lang: voiceData.meta.language || 'zh',
      media_type: 'wav',
    }),
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) throw new Error(`GPT-SoVITS 接口错误 (${res.status}): ${(await res.text()).slice(0, 200)}`);
  return { audioBuffer: Buffer.from(await res.arrayBuffer()), mimeType: res.headers.get('content-type') || 'audio/wav' };
}

async function synthesizeOpenAITts(text, ttsCfg) {
  const baseUrl = (ttsCfg.baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
  const res = await fetch(`${baseUrl}/audio/speech`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(ttsCfg.apiKey ? { Authorization: `Bearer ${ttsCfg.apiKey}` } : {}),
    },
    body: JSON.stringify({
      model: ttsCfg.model || 'tts-1',
      voice: ttsCfg.voice || 'alloy',
      input: text,
      response_format: 'mp3',
    }),
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`OpenAI TTS 错误 (${res.status}): ${(await res.text()).slice(0, 200)}`);
  return { audioBuffer: Buffer.from(await res.arrayBuffer()), mimeType: 'audio/mpeg' };
}

export async function synthesizeClonedOrApiVoice(text, config) {
  const provider = config.tts?.provider;
  if (provider === 'siliconflow-cosyvoice') {
    return synthesizeSiliconFlowCosyVoice(text, config.tts);
  }
  if (provider === 'elevenlabs') {
    return synthesizeElevenLabs(text, config.tts);
  }
  if (provider === 'custom-clone') {
    return synthesizeCustomClone(text, config);
  }
  if (provider === 'openai-tts') {
    return synthesizeOpenAITts(text, config.tts);
  }
  throw new Error(`Unsupported voice cloning / API TTS provider: ${provider}`);
}
