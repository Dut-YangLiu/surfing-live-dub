import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const LANG_TO_MAC_VOICE = {
  'zh-CN': 'Tingting',
  'zh-TW': 'Meijia',
  'en-US': 'Samantha',
  'en-GB': 'Daniel',
  'ja-JP': 'Kyoko',
  'ko-KR': 'Yuna',
  'fr-FR': 'Thomas',
  'de-DE': 'Anna',
  'es-ES': 'Monica',
  'ru-RU': 'Milena',
  'pt-BR': 'Luciana',
  'ar-SA': 'Majed',
};

export async function synthesizeMacSay(text, config) {
  const voice = LANG_TO_MAC_VOICE[config.targetLang] || 'Tingting';
  const tmpBase = path.join(os.tmpdir(), `surfing-say-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const aiffPath = `${tmpBase}.aiff`;
  const wavPath = `${tmpBase}.wav`;

  try {
    await execFileAsync('say', ['-v', voice, '-o', aiffPath, text], { timeout: 15000 });
    await execFileAsync('afconvert', ['-f', 'WAVE', '-d', 'LEI16@22050', aiffPath, wavPath], { timeout: 10000 });
    const audioBuffer = await fs.readFile(wavPath);
    return { audioBuffer, mimeType: 'audio/wav' };
  } finally {
    await fs.unlink(aiffPath).catch(() => {});
    await fs.unlink(wavPath).catch(() => {});
  }
}
