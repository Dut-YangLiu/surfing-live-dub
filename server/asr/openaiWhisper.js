import { encodeWav } from '../wav.js';

export async function transcribeOpenAIWhisper(float32Samples16k, config) {
  const asrCfg = config.asr || {};
  const isGroq = asrCfg.provider === 'groq';
  const baseUrl = (
    asrCfg.baseUrl || (isGroq ? 'https://api.groq.com/openai/v1' : 'https://api.openai.com/v1')
  ).replace(/\/+$/, '');
  const apiKey = asrCfg.apiKey || '';
  const model = asrCfg.model || (isGroq ? 'whisper-large-v3-turbo' : 'whisper-1');

  if (!apiKey) {
    throw new Error(isGroq ? '请先填写 Groq API Key（官网可免费申请）' : '请先填写 OpenAI 兼容 ASR API Key');
  }

  const wavBuffer = encodeWav(float32Samples16k, 16000);
  const form = new FormData();
  form.append('file', new Blob([wavBuffer], { type: 'audio/wav' }), 'segment.wav');
  form.append('model', model);
  form.append('response_format', 'json');
  form.append('temperature', '0');

  if (config.sourceLang && config.sourceLang !== 'auto') {
    form.append('language', config.sourceLang);
  }
  if (config.translator?.hotwords) {
    form.append('prompt', config.translator.hotwords.slice(0, 300));
  }

  const res = await fetch(`${baseUrl}/audio/transcriptions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}` },
    body: form,
    signal: AbortSignal.timeout(15000),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`ASR API 请求失败 (${res.status}): ${errText.slice(0, 200)}`);
  }

  const data = await res.json();
  return (data?.text || '').trim();
}
