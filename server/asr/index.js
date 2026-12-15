import { transcribeLocalWhisper } from './localWhisper.js';
import { transcribeOpenAIWhisper } from './openaiWhisper.js';

const HALLUCINATION_PATTERNS = [
  /^\[.*\]$/,
  /^\(.*\)$/,
  /^[\s.,!?。，！？…♪♫~-]+$/,
  /^(thank you|thanks for watching|subscribe|bye|you|um+|uh+|hmm+)\.?$/i,
  /^(谢谢观看|感谢观看|请订阅|字幕|优优独播剧场|请不吝点赞|谢谢大家)[。！!.]*$/,
  /^(ご視聴ありがとうございました|ありがとうございました|お疲れ様でした)[。！!.]*$/,
];

function cleanAsrText(raw) {
  const text = (raw || '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  if (text.length <= 1 && !/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(text)) return '';
  for (const pattern of HALLUCINATION_PATTERNS) {
    if (pattern.test(text)) return '';
  }
  return text;
}

export async function transcribeAudio(float32Samples16k, config) {
  if (!float32Samples16k || float32Samples16k.length < 3200) {
    return '';
  }
  const provider = config.asr?.provider || 'local-whisper';
  let text = '';
  if (provider === 'groq' || provider === 'openai-compatible') {
    text = await transcribeOpenAIWhisper(float32Samples16k, config);
  } else {
    text = await transcribeLocalWhisper(float32Samples16k, config);
  }
  return cleanAsrText(text);
}
