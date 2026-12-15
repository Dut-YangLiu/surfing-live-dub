import { synthesizeEdgeTts } from './edgeTts.js';
import { synthesizeClonedOrApiVoice } from './voiceClone.js';
import { synthesizeMacSay } from './macSay.js';

export async function synthesizeSpeech(text, config, overrideOptions = {}) {
  const cleaned = (text || '').trim();
  if (!cleaned) return null;

  const ttsCfg = { ...(config.tts || {}), ...overrideOptions };
  const mergedConfig = { ...config, tts: ttsCfg };
  const provider = ttsCfg.provider || 'edge-tts';

  if (provider === 'mac-say') {
    return synthesizeMacSay(cleaned, mergedConfig);
  }

  if (provider === 'edge-tts') {
    try {
      return await synthesizeEdgeTts(cleaned, {
        voice: ttsCfg.voice,
        rate: ttsCfg.rate,
        pitch: ttsCfg.pitch,
      });
    } catch (err) {
      console.warn('[tts] Edge-TTS failed, falling back to macOS say:', err.message);
      return synthesizeMacSay(cleaned, mergedConfig);
    }
  }

  return synthesizeClonedOrApiVoice(cleaned, mergedConfig);
}
