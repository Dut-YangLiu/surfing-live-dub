import http from 'node:http';
import { WebSocketServer } from 'ws';
import {
  SOURCE_LANGUAGES,
  TARGET_LANGUAGES,
  loadConfig,
  saveConfig,
} from './config.js';
import { decodeWav, resampleLinear } from './wav.js';
import { transcribeAudio } from './asr/index.js';
import {
  ensureLocalWhisper,
  getLocalWhisperStatus,
  onAsrProgress,
} from './asr/localWhisper.js';
import { translateText } from './translate/index.js';
import { listEdgeVoices } from './tts/edgeTts.js';
import { synthesizeSpeech } from './tts/index.js';
import {
  deleteClonedVoice,
  getClonedVoiceAudio,
  listClonedVoices,
  saveClonedVoice,
} from './tts/voiceClone.js';
import { GeminiLiveBridge, testGeminiLiveConnection } from './geminiLive.js';

const PORT = Number(process.env.PORT || 18765);
const HOST = process.env.HOST || '127.0.0.1';

const PREVIEW_TEXT_BY_LANG = {
  'zh-CN': '你好，这是实时同声传译的语音试听效果，原声与译声音量可独立调节。',
  'zh-TW': '你好，這是即時同步口譯的語音試聽效果，原聲與譯聲音量可獨立調整。',
  'en-US': 'Hello, this is a live simultaneous interpretation voice preview with dual-track volume control.',
  'en-GB': 'Hello, this is a live simultaneous interpretation voice preview with dual-track volume control.',
  'ja-JP': 'こんにちは、リアルタイム同時通訳の音声プレビューです。',
  'ko-KR': '안녕하세요, 실시간 동시통역 음성 미리듣기입니다.',
  'fr-FR': 'Bonjour, ceci est un aperçu vocal de la traduction simultanée en temps réel.',
  'de-DE': 'Hallo, dies ist eine Sprachvorschau der Echtzeit-Simultandolmetschung.',
  'es-ES': 'Hola, esta es una vista previa de voz de la interpretación simultánea en tiempo real.',
  'ru-RU': 'Привет, это предварительный просмотр голоса синхронного перевода в реальном времени.',
  'pt-BR': 'Olá, esta é uma prévia de voz da interpretação simultânea em tempo real.',
  'ar-SA': 'مرحبًا، هذه معاينة صوتية للترجمة الفورية المباشرة.',
};

function setCors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
}

function sendJson(res, status, data) {
  setCors(res);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

async function readJsonBody(req, maxBytes = 25 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      throw new Error('Request body too large');
    }
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  return text ? JSON.parse(text) : {};
}

function int16Base64ToFloat32(base64Str) {
  const buf = Buffer.from(base64Str, 'base64');
  const len = Math.floor(buf.length / 2);
  const out = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    out[i] = buf.readInt16LE(i * 2) / 32768;
  }
  return out;
}

const server = http.createServer(async (req, res) => {
  setCors(res);
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const urlObj = new URL(req.url || '/', `http://${HOST}:${PORT}`);
  const pathname = urlObj.pathname;

  try {
    if (req.method === 'GET' && pathname === '/api/health') {
      return sendJson(res, 200, {
        ok: true,
        version: '1.0.0',
        asrStatus: getLocalWhisperStatus(),
        config: loadConfig(),
      });
    }

    if (req.method === 'GET' && pathname === '/api/languages') {
      return sendJson(res, 200, {
        sourceLanguages: SOURCE_LANGUAGES,
        targetLanguages: TARGET_LANGUAGES,
      });
    }

    if (req.method === 'GET' && pathname === '/api/config') {
      return sendJson(res, 200, loadConfig());
    }

    if (req.method === 'POST' && pathname === '/api/config') {
      const prev = loadConfig();
      const patch = await readJsonBody(req);
      const updated = saveConfig(patch);
      const liveConfigChanged =
        prev.mode !== updated.mode ||
        prev.targetLang !== updated.targetLang ||
        prev.translator?.hotwords !== updated.translator?.hotwords ||
        JSON.stringify(prev.geminiLive) !== JSON.stringify(updated.geminiLive);
      if (liveConfigChanged) {
        restartActiveGeminiBridges();
      }
      broadcastWs({ type: 'config_updated', config: updated });
      return sendJson(res, 200, updated);
    }

    if (req.method === 'POST' && pathname === '/api/gemini-live/test') {
      const body = await readJsonBody(req);
      const current = loadConfig();
      const testCfg = {
        ...current,
        targetLang: body.targetLang || current.targetLang,
        geminiLive: { ...(current.geminiLive || {}), ...(body.geminiLive || {}) },
      };
      const result = await testGeminiLiveConnection(testCfg);
      return sendJson(res, 200, result);
    }

    if (req.method === 'GET' && pathname === '/api/voices') {
      const lang = urlObj.searchParams.get('lang') || '';
      const voices = await listEdgeVoices(lang);
      return sendJson(res, 200, { voices });
    }

    if (req.method === 'GET' && pathname === '/api/cloned-voices') {
      return sendJson(res, 200, { voices: listClonedVoices() });
    }

    if (req.method === 'POST' && pathname === '/api/cloned-voices') {
      const body = await readJsonBody(req);
      if (!body.audioBase64) {
        return sendJson(res, 400, { error: 'Missing audioBase64' });
      }
      const audioBuffer = Buffer.from(body.audioBase64, 'base64');
      let refText = (body.refText || '').trim();

      // Auto-transcribe WAV reference audio if user left refText empty and ASR is ready
      if (!refText && (body.ext === 'wav' || !body.ext)) {
        try {
          const cfg = loadConfig();
          const canAutoAsr =
            cfg.asr.provider !== 'local-whisper' || getLocalWhisperStatus().status === 'ready';
          if (canAutoAsr) {
            const { samples, sampleRate } = decodeWav(audioBuffer);
            const samples16k = resampleLinear(samples, sampleRate, 16000);
            refText = await transcribeAudio(samples16k, cfg);
          }
        } catch (err) {
          console.warn('[voices] Auto-transcribe reference skipped:', err.message);
        }
      }

      const saved = saveClonedVoice({
        name: body.name || '参考人声',
        audioBuffer,
        ext: body.ext || 'wav',
        refText,
        language: body.language || 'zh',
        source: body.source || 'upload',
      });
      broadcastWs({ type: 'cloned_voices_updated', voices: listClonedVoices() });
      return sendJson(res, 200, { voice: saved });
    }

    const voiceAudioMatch = pathname.match(/^\/api\/cloned-voices\/([^/]+)\/audio$/);
    if (req.method === 'GET' && voiceAudioMatch) {
      const found = getClonedVoiceAudio(decodeURIComponent(voiceAudioMatch[1]));
      if (!found) return sendJson(res, 404, { error: 'Voice not found' });
      res.writeHead(200, {
        'Content-Type': found.mimeType,
        'Content-Length': found.buffer.length,
        'Cache-Control': 'no-cache',
      });
      res.end(found.buffer);
      return;
    }

    const voiceDeleteMatch = pathname.match(/^\/api\/cloned-voices\/([^/]+)$/);
    if (req.method === 'DELETE' && voiceDeleteMatch) {
      const ok = deleteClonedVoice(decodeURIComponent(voiceDeleteMatch[1]));
      if (!ok) return sendJson(res, 404, { error: 'Voice not found' });
      broadcastWs({ type: 'cloned_voices_updated', voices: listClonedVoices() });
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && pathname === '/api/tts/preview') {
      const body = await readJsonBody(req);
      const cfg = loadConfig();
      const targetLang = body.targetLang || cfg.targetLang;
      const text = body.text || PREVIEW_TEXT_BY_LANG[targetLang] || PREVIEW_TEXT_BY_LANG['zh-CN'];
      const result = await synthesizeSpeech(text, { ...cfg, targetLang }, body.tts || {});
      if (!result) return sendJson(res, 400, { error: 'Empty TTS output' });
      return sendJson(res, 200, {
        mimeType: result.mimeType,
        audioBase64: result.audioBuffer.toString('base64'),
        text,
      });
    }

    if (req.method === 'POST' && pathname === '/api/asr/preload') {
      const body = await readJsonBody(req);
      const cfg = loadConfig();
      const model = body.localModel || cfg.asr.localModel;
      const hfMirror = body.hfMirror ?? cfg.asr.hfMirror;
      ensureLocalWhisper(model, hfMirror).catch((err) => {
        console.error('[asr] Preload error:', err.message);
      });
      return sendJson(res, 200, { ok: true, status: getLocalWhisperStatus() });
    }

    return sendJson(res, 404, { error: 'Not found' });
  } catch (err) {
    console.error('[http] Error:', err);
    return sendJson(res, 500, { error: err.message || 'Internal server error' });
  }
});

const wss = new WebSocketServer({ server, path: '/ws' });
const activeGeminiBridges = new Set();

function restartActiveGeminiBridges() {
  for (const bridge of activeGeminiBridges) {
    bridge.restart();
  }
}

function broadcastWs(payload) {
  const msg = JSON.stringify(payload);
  for (const client of wss.clients) {
    if (client.readyState === 1) {
      client.send(msg);
    }
  }
}

onAsrProgress((state) => {
  broadcastWs({ type: 'asr_status', status: state });
});

wss.on('connection', (ws) => {
  ws.send(
    JSON.stringify({
      type: 'hello',
      config: loadConfig(),
      asrStatus: getLocalWhisperStatus(),
    })
  );

  // Per-connection Gemini Live Translate bridge (eagerly pre-connect when gemini-live mode is active!)
  const geminiBridge = new GeminiLiveBridge(
    () => loadConfig(),
    (payload) => {
      if (ws.readyState === 1) {
        ws.send(JSON.stringify(payload));
      }
    }
  );
  activeGeminiBridges.add(geminiBridge);

  const initCfg = loadConfig();
  if (initCfg.mode === 'gemini-live' && initCfg.geminiLive?.apiKey?.trim()) {
    geminiBridge.ensureConnected().catch((err) => {
      if (ws.readyState === 1) {
        ws.send(JSON.stringify({ type: 'pipeline_error', message: err.message }));
      }
    });
  }

  // Per-connection ordered pipeline queue (drops stale backlog if CPU falls behind)
  const queue = [];
  let processing = false;

  async function drainQueue() {
    if (processing) return;
    processing = true;
    while (queue.length > 0 && ws.readyState === 1) {
      // Keep queue fresh for real-time dubbing (max 3 pending segments)
      while (queue.length > 3) {
        const dropped = queue.shift();
        ws.send(JSON.stringify({ type: 'segment_dropped', id: dropped.id }));
      }
      const item = queue.shift();
      const t0 = Date.now();
      try {
        const cfg = loadConfig();
        let samples16k = int16Base64ToFloat32(item.pcmInt16Base64);
        if (item.sampleRate && item.sampleRate !== 16000) {
          samples16k = resampleLinear(samples16k, item.sampleRate, 16000);
        }

        const sourceText = await transcribeAudio(samples16k, cfg);
        if (!sourceText) {
          ws.send(JSON.stringify({ type: 'segment_empty', id: item.id }));
          continue;
        }

        const asrMs = Date.now() - t0;
        if (ws.readyState === 1) {
          ws.send(
            JSON.stringify({
              type: 'asr_result',
              id: item.id,
              sourceText,
              asrMs,
            })
          );
        }

        const translatedText = await translateText(sourceText, cfg);
        if (!translatedText) continue;

        const translateMs = Date.now() - t0 - asrMs;
        const ttsResult = await synthesizeSpeech(translatedText, cfg);
        const totalMs = Date.now() - t0;

        if (ws.readyState === 1) {
          ws.send(
            JSON.stringify({
              type: 'dub_result',
              id: item.id,
              sourceText,
              translatedText,
              mimeType: ttsResult?.mimeType || 'audio/mpeg',
              audioBase64: ttsResult ? ttsResult.audioBuffer.toString('base64') : '',
              latencyMs: totalMs,
              breakdown: { asrMs, translateMs, ttsMs: totalMs - asrMs - translateMs },
              targetLang: cfg.targetLang,
              timestamp: Date.now(),
            })
          );
        }
      } catch (err) {
        console.error('[ws] Pipeline error:', err.message);
        if (ws.readyState === 1) {
          ws.send(
            JSON.stringify({
              type: 'pipeline_error',
              id: item.id,
              message: err.message,
            })
          );
        }
      }
    }
    processing = false;
  }

  let lastGeminiErrTime = 0;

  ws.on('message', (raw) => {
    try {
      const msg = JSON.parse(raw.toString('utf8'));
      if (msg.type === 'audio_segment' && msg.pcmInt16Base64) {
        if (loadConfig().mode !== 'gemini-live') {
          queue.push(msg);
          drainQueue();
        }
      } else if (msg.type === 'pcm_stream' && msg.pcmInt16Base64) {
        if (loadConfig().mode === 'gemini-live') {
          geminiBridge.sendAudioChunk(msg.pcmInt16Base64, msg.sampleRate || 16000).catch((err) => {
            const now = Date.now();
            if (now - lastGeminiErrTime > 4000) {
              lastGeminiErrTime = now;
              if (ws.readyState === 1) {
                ws.send(JSON.stringify({ type: 'pipeline_error', message: err.message }));
              }
            }
          });
        }
      } else if (msg.type === 'ping') {
        ws.send(JSON.stringify({ type: 'pong', ts: Date.now() }));
      }
    } catch (err) {
      console.warn('[ws] Invalid message:', err.message);
    }
  });

  ws.on('close', () => {
    activeGeminiBridges.delete(geminiBridge);
    geminiBridge.close();
  });
});

server.listen(PORT, HOST, () => {
  console.log(`\n🎙️  Surfing Live Dub 同声传译本地引擎已启动`);
  console.log(`   HTTP API : http://${HOST}:${PORT}`);
  console.log(`   WebSocket: ws://${HOST}:${PORT}/ws`);
  console.log(`   请在 Chrome 扩展侧边栏点击「开始同传」即可使用\n`);
});
