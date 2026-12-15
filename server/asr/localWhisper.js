import path from 'node:path';
import { env, pipeline } from '@xenova/transformers';
import { DATA_DIR } from '../config.js';

env.cacheDir = path.join(DATA_DIR, 'models');
env.allowLocalModels = true;

let transcriber = null;
let loadedModelName = null;
let loadingPromise = null;
let loadState = { status: 'idle', model: '', progress: 0, message: '尚未加载本地 Whisper 模型' };

const progressListeners = new Set();

export function onAsrProgress(listener) {
  progressListeners.add(listener);
  return () => progressListeners.delete(listener);
}

function emitProgress(next) {
  loadState = { ...loadState, ...next };
  for (const fn of progressListeners) {
    try {
      fn(loadState);
    } catch {
      // ignore listener errors
    }
  }
}

export function getLocalWhisperStatus() {
  return loadState;
}

export async function ensureLocalWhisper(modelName = 'Xenova/whisper-base', hfMirror = '') {
  const targetModel = modelName || 'Xenova/whisper-base';
  if (hfMirror && hfMirror.trim()) {
    env.remoteHost = hfMirror.trim().replace(/\/+$/, '') + '/';
  } else {
    env.remoteHost = 'https://huggingface.co/';
  }

  if (transcriber && loadedModelName === targetModel) {
    return transcriber;
  }

  if (loadingPromise && loadedModelName === targetModel) {
    return loadingPromise;
  }

  loadedModelName = targetModel;
  emitProgress({
    status: 'loading',
    model: targetModel,
    progress: 0,
    message: `正在加载/下载本地模型 ${targetModel}（首次需下载，之后离线秒开）...`,
  });

  let lastKey = '';
  loadingPromise = pipeline('automatic-speech-recognition', targetModel, {
    quantized: true,
    progress_callback: (info) => {
      if (info.status === 'progress' && typeof info.progress === 'number') {
        const pct = Math.round(info.progress);
        const key = `${info.file || ''}:${pct}`;
        if (key === lastKey) return;
        lastKey = key;
        emitProgress({
          status: 'loading',
          model: targetModel,
          progress: pct,
          message: `下载模型文件 ${info.file || ''} (${pct}%)`,
        });
      } else if (info.status === 'ready') {
        emitProgress({
          status: 'ready',
          model: targetModel,
          progress: 100,
          message: `本地模型 ${targetModel} 已就绪`,
        });
      }
    },
  })
    .then((pipe) => {
      transcriber = pipe;
      emitProgress({
        status: 'ready',
        model: targetModel,
        progress: 100,
        message: `本地模型 ${targetModel} 已就绪`,
      });
      return pipe;
    })
    .catch((err) => {
      loadedModelName = null;
      transcriber = null;
      emitProgress({
        status: 'error',
        model: targetModel,
        progress: 0,
        message: `模型加载失败: ${err.message}`,
      });
      throw err;
    })
    .finally(() => {
      loadingPromise = null;
    });

  return loadingPromise;
}

const WHISPER_LANG_MAP = {
  en: 'english',
  zh: 'chinese',
  ja: 'japanese',
  ko: 'korean',
  fr: 'french',
  de: 'german',
  es: 'spanish',
  ru: 'russian',
  pt: 'portuguese',
};

export async function transcribeLocalWhisper(float32Samples16k, config) {
  const modelName = config.asr?.localModel || 'Xenova/whisper-base';
  const hfMirror = config.asr?.hfMirror || '';
  const pipe = await ensureLocalWhisper(modelName, hfMirror);

  const opts = {
    chunk_length_s: 30,
    stride_length_s: 3,
    task: 'transcribe',
  };

  if (config.sourceLang && config.sourceLang !== 'auto') {
    opts.language = WHISPER_LANG_MAP[config.sourceLang] || config.sourceLang;
  }

  const output = await pipe(float32Samples16k, opts);
  return (output?.text || '').trim();
}
