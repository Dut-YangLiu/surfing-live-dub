/**
 * Surfing Offscreen Dual-Track Audio Engine
 *
 * Audio Graph:
 *   tabCapture MediaStreamSource (100% lossless original)
 *     ├──► originalGainNode (0.0 .. 1.0 + Auto-Ducking) ──► destination
 *     └──► ScriptProcessorNode ──► 16kHz PCM VAD Segmenter ──► ws://127.0.0.1:18765/ws
 *                              └──► Optional 8s speaker voice sampler (WAV)
 *
 *   ws dub_result (MP3/WAV)
 *     └──► decodeAudioData ──► BufferSource (adaptive catchup rate)
 *            └──► dubGainNode (0.0 .. 2.0) ──► limiter ──► destination
 */

const SERVER_HTTP = 'http://127.0.0.1:18765';
const SERVER_WS = 'ws://127.0.0.1:18765/ws';

let mediaStream = null;
let audioCtx = null;
let sourceNode = null;
let originalGain = null;
let dubGain = null;
let dubLimiter = null;
let dubAnalyser = null;
let processorNode = null;
let silentSink = null;

let ws = null;
let wsReconnectTimer = null;
let running = false;
let engineMode = 'pipeline'; // 'pipeline' | 'gemini-live'

// Gemini Live continuous PCM streaming & gapless playback state
let lastActiveVoiceMs = 0;
let liveStreamBuf = [];
let liveStreamSamples = 0;
const LIVE_CHUNK_SAMPLES = 2048; // ~128ms @ 16kHz
let nextPcmPlayTime = 0;
let livePcmActiveCount = 0;
let livePcmSources = new Set();

let audioConfig = {
  originalVolume: 0.2,
  dubVolume: 1.0,
  autoDucking: true,
  duckLevel: 0.1,
  playbackDelay: '1s',
  catchupSpeed: true,
};

// VAD & segmentation state
const TARGET_SR = 16000;
const VAD_THRESHOLD = 0.011;
const PRE_ROLL_SAMPLES = Math.round(TARGET_SR * 0.35);
const MIN_SPEECH_SAMPLES = Math.round(TARGET_SR * 0.65);

let preRollChunks = [];
let preRollLen = 0;
let speechChunks = [];
let speechLen = 0;
let inSpeech = false;
let silenceSamples = 0;
let segmentSeq = 0;

// Dubbing playback queue
const dubQueue = [];
let isPlayingDub = false;
let currentDubSource = null;
let unduckTimer = null;

// Live meter reporting
let latestOrigRms = 0;
let meterTimer = null;

// Speaker voice sample capture state
let sampleCapture = null;

function emitEvent(event, payload) {
  chrome.runtime.sendMessage({
    type: 'OFFSCREEN_EVENT',
    event,
    payload,
  }).catch(() => {});
}

function getVadLimits() {
  const mode = audioConfig.playbackDelay || '1s';
  if (mode === 'instant') {
    return { silenceFlush: Math.round(TARGET_SR * 0.48), maxSpeech: Math.round(TARGET_SR * 5.5) };
  }
  if (mode === '2s') {
    return { silenceFlush: Math.round(TARGET_SR * 1.15), maxSpeech: Math.round(TARGET_SR * 11.0) };
  }
  return { silenceFlush: Math.round(TARGET_SR * 0.78), maxSpeech: Math.round(TARGET_SR * 8.0) };
}

function downsampleLinear(input, inRate, outRate) {
  if (inRate === outRate) return new Float32Array(input);
  const ratio = inRate / outRate;
  const outLen = Math.max(1, Math.round(input.length / ratio));
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const src = i * ratio;
    const i0 = Math.floor(src);
    const i1 = Math.min(input.length - 1, i0 + 1);
    const f = src - i0;
    out[i] = input[i0] * (1 - f) + input[i1] * f;
  }
  return out;
}

function concatFloat32(chunks) {
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Float32Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

function float32ToInt16Base64(samples) {
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(i * 2, s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff), true);
  }
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function encodeWavBase64(samples, sampleRate = 16000) {
  const dataSize = samples.length * 2;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);
  const writeStr = (off, str) => {
    for (let i = 0; i < str.length; i++) view.setUint8(off + i, str.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, dataSize, true);
  let offset = 44;
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff), true);
    offset += 2;
  }
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function base64ToArrayBuffer(b64) {
  const binary = atob(b64);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

function applyGainImmediate(ducked = false) {
  if (!audioCtx || !originalGain || !dubGain) return;
  const now = audioCtx.currentTime;
  const baseOrig = Math.max(0, Math.min(1, Number(audioConfig.originalVolume ?? 0.2)));
  const duckTarget = Math.min(baseOrig, Math.max(0, Math.min(1, Number(audioConfig.duckLevel ?? 0.1))));
  const targetOrig = ducked && audioConfig.autoDucking ? duckTarget : baseOrig;

  originalGain.gain.cancelScheduledValues(now);
  originalGain.gain.setValueAtTime(originalGain.gain.value, now);
  originalGain.gain.linearRampToValueAtTime(targetOrig, now + (ducked ? 0.1 : 0.22));

  const targetDub = Math.max(0, Math.min(2, Number(audioConfig.dubVolume ?? 1.0)));
  dubGain.gain.cancelScheduledValues(now);
  dubGain.gain.setValueAtTime(dubGain.gain.value, now);
  dubGain.gain.linearRampToValueAtTime(targetDub, now + 0.08);
}

function flushSpeechSegment() {
  if (!speechChunks.length) return;
  const combined = concatFloat32(speechChunks);
  speechChunks = [];
  speechLen = 0;
  inSpeech = false;
  silenceSamples = 0;

  if (combined.length < MIN_SPEECH_SAMPLES) return;
  if (!ws || ws.readyState !== WebSocket.OPEN) return;

  const id = ++segmentSeq;
  ws.send(
    JSON.stringify({
      type: 'audio_segment',
      id,
      sampleRate: TARGET_SR,
      pcmInt16Base64: float32ToInt16Base64(combined),
    })
  );
}

function processAudioFrame(mono16k) {
  // Compute RMS level
  let sumSq = 0;
  for (let i = 0; i < mono16k.length; i++) {
    sumSq += mono16k[i] * mono16k[i];
  }
  const rms = Math.sqrt(sumSq / mono16k.length);
  latestOrigRms = rms;

  // Handle speaker voice sample capture if active
  if (sampleCapture) {
    sampleCapture.chunks.push(mono16k);
    sampleCapture.collected += mono16k.length;
    const pct = Math.min(100, Math.round((sampleCapture.collected / sampleCapture.targetSamples) * 100));
    emitEvent('sample_progress', { percent: pct });
    if (sampleCapture.collected >= sampleCapture.targetSamples) {
      const cap = sampleCapture;
      sampleCapture = null;
      const wavSamples = concatFloat32(cap.chunks).subarray(0, cap.targetSamples);
      const audioBase64 = encodeWavBase64(wavSamples, TARGET_SR);
      cap.resolve(audioBase64);
    }
  }

  // Gemini Live mode: stream continuous ~128ms PCM chunks directly (auto-gates after 3.5s silence to save quota!)
  if (engineMode === 'gemini-live') {
    const nowMs = Date.now();
    if (rms >= 0.004) {
      lastActiveVoiceMs = nowMs;
    }
    if (nowMs - lastActiveVoiceMs <= 3500 && ws && ws.readyState === WebSocket.OPEN) {
      liveStreamBuf.push(mono16k);
      liveStreamSamples += mono16k.length;
      if (liveStreamSamples >= LIVE_CHUNK_SAMPLES) {
        const chunk = concatFloat32(liveStreamBuf);
        liveStreamBuf = [];
        liveStreamSamples = 0;
        ws.send(
          JSON.stringify({
            type: 'pcm_stream',
            sampleRate: TARGET_SR,
            pcmInt16Base64: float32ToInt16Base64(chunk),
          })
        );
      }
    } else if (liveStreamSamples > 0) {
      liveStreamBuf = [];
      liveStreamSamples = 0;
    }
    inSpeech = nowMs - lastActiveVoiceMs <= 1200;
    return;
  }

  // Maintain pre-roll ring buffer
  preRollChunks.push(mono16k);
  preRollLen += mono16k.length;
  while (preRollLen > PRE_ROLL_SAMPLES && preRollChunks.length > 1) {
    const removed = preRollChunks.shift();
    preRollLen -= removed.length;
  }

  const { silenceFlush, maxSpeech } = getVadLimits();
  const isVoice = rms >= VAD_THRESHOLD;

  if (isVoice) {
    if (!inSpeech) {
      inSpeech = true;
      speechChunks = [...preRollChunks];
      speechLen = preRollLen;
    } else {
      speechChunks.push(mono16k);
      speechLen += mono16k.length;
    }
    silenceSamples = 0;
    if (speechLen >= maxSpeech) {
      flushSpeechSegment();
    }
  } else if (inSpeech) {
    speechChunks.push(mono16k);
    speechLen += mono16k.length;
    silenceSamples += mono16k.length;
    if (silenceSamples >= silenceFlush || speechLen >= maxSpeech) {
      flushSpeechSegment();
    }
  }
}

async function playNextDub() {
  if (isPlayingDub || !running || !audioCtx || dubQueue.length === 0) return;

  // Keep real-time latency tight if dubbing queue backs up
  while (dubQueue.length > 3) {
    dubQueue.shift();
  }

  const item = dubQueue.shift();
  isPlayingDub = true;
  if (unduckTimer) {
    clearTimeout(unduckTimer);
    unduckTimer = null;
  }
  applyGainImmediate(true);

  try {
    const arrayBuf = base64ToArrayBuffer(item.audioBase64);
    const decoded = await audioCtx.decodeAudioData(arrayBuf.slice(0));
    if (!running || !audioCtx) return;

    const src = audioCtx.createBufferSource();
    src.buffer = decoded;
    // Adaptive slight speed-up when queue has backlog so dubbing stays synced
    if (audioConfig.catchupSpeed && dubQueue.length >= 1) {
      src.playbackRate.value = dubQueue.length >= 2 ? 1.22 : 1.12;
    } else {
      src.playbackRate.value = 1.0;
    }

    src.connect(dubGain);
    currentDubSource = src;

    await new Promise((resolve) => {
      src.onended = resolve;
      src.start(0);
    });
  } catch (err) {
    console.warn('[offscreen] Dub playback error:', err.message);
  } finally {
    currentDubSource = null;
    isPlayingDub = false;
    if (dubQueue.length > 0 && running) {
      playNextDub();
    } else {
      unduckTimer = setTimeout(() => {
        if (!isPlayingDub) applyGainImmediate(false);
      }, 240);
    }
  }
}

function int16Base64ToFloat32(b64) {
  const buf = base64ToArrayBuffer(b64);
  const view = new DataView(buf);
  const len = Math.floor(buf.byteLength / 2);
  const out = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    out[i] = view.getInt16(i * 2, true) / 32768;
  }
  return out;
}

function scheduleLivePcmChunk(pcmInt16Base64, sampleRate = 24000) {
  if (!running || !audioCtx || !dubGain) return;
  const samples = int16Base64ToFloat32(pcmInt16Base64);
  if (!samples.length) return;

  const audioBuf = audioCtx.createBuffer(1, samples.length, sampleRate);
  audioBuf.copyToChannel(samples, 0);

  const src = audioCtx.createBufferSource();
  src.buffer = audioBuf;
  src.connect(dubGain);

  const now = audioCtx.currentTime;
  // Strictly monotonic gapless scheduling (never rewind over active speech!).
  // Only if lag exceeds 12s (e.g. tab throttled), cleanly stop stale buffers before resyncing.
  if (nextPcmPlayTime - now > 12.0) {
    for (const oldSrc of livePcmSources) {
      try {
        oldSrc.stop();
      } catch {
        // ignore
      }
    }
    livePcmSources.clear();
    livePcmActiveCount = 0;
    nextPcmPlayTime = now + 0.05;
  } else if (nextPcmPlayTime < now + 0.02) {
    nextPcmPlayTime = now + 0.04;
  }
  const startAt = nextPcmPlayTime;
  nextPcmPlayTime += audioBuf.duration;

  if (unduckTimer) {
    clearTimeout(unduckTimer);
    unduckTimer = null;
  }
  if (livePcmActiveCount === 0) {
    applyGainImmediate(true);
  }
  livePcmActiveCount += 1;
  livePcmSources.add(src);

  src.onended = () => {
    livePcmSources.delete(src);
    livePcmActiveCount = Math.max(0, livePcmActiveCount - 1);
    if (livePcmActiveCount === 0 && !isPlayingDub) {
      unduckTimer = setTimeout(() => {
        if (livePcmActiveCount === 0 && !isPlayingDub) {
          applyGainImmediate(false);
        }
      }, 340);
    }
  };
  src.start(startAt);
}

function connectWebSocket() {
  if (!running) return;
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;

  ws = new WebSocket(SERVER_WS);
  ws.onopen = () => {
    emitEvent('ws_status', { connected: true });
  };

  ws.onmessage = (ev) => {
    try {
      const msg = JSON.parse(ev.data);
      if (msg.type === 'hello' || msg.type === 'config_updated') {
        if (msg.config?.mode) {
          engineMode = msg.config.mode;
        }
      } else if (msg.type === 'asr_status') {
        emitEvent('asr_status', msg.status);
      } else if (msg.type === 'gemini_status') {
        emitEvent('gemini_status', msg);
      } else if (msg.type === 'live_pcm_chunk' && msg.pcmInt16Base64) {
        if (msg.latencyMs) {
          emitEvent('latency', { latencyMs: msg.latencyMs });
        }
        scheduleLivePcmChunk(msg.pcmInt16Base64, msg.sampleRate || 24000);
      } else if (msg.type === 'live_subtitle') {
        emitEvent('subtitle', {
          id: `live_${msg.id}`,
          sourceText: msg.sourceText || '',
          translatedText: msg.translatedText || '',
          timestamp: msg.timestamp || Date.now(),
          pending: Boolean(msg.pending),
        });
      } else if (msg.type === 'asr_result') {
        emitEvent('subtitle', {
          id: msg.id,
          sourceText: msg.sourceText,
          translatedText: '',
          pending: true,
        });
      } else if (msg.type === 'dub_result') {
        emitEvent('subtitle', {
          id: msg.id,
          sourceText: msg.sourceText,
          translatedText: msg.translatedText,
          latencyMs: msg.latencyMs,
          breakdown: msg.breakdown,
          timestamp: msg.timestamp,
          pending: false,
        });
        if (msg.audioBase64) {
          dubQueue.push(msg);
          playNextDub();
        }
      } else if (msg.type === 'pipeline_error') {
        emitEvent('pipeline_error', { message: msg.message });
      }
    } catch (err) {
      console.warn('[offscreen] WS message error:', err);
    }
  };

  ws.onclose = () => {
    emitEvent('ws_status', { connected: false });
    if (running) {
      wsReconnectTimer = setTimeout(connectWebSocket, 1800);
    }
  };

  ws.onerror = () => {
    emitEvent('ws_status', { connected: false });
  };
}

async function startCapture(streamId, initialAudioConfig) {
  await stopCapture();
  if (initialAudioConfig) {
    audioConfig = { ...audioConfig, ...initialAudioConfig };
  }

  mediaStream = await navigator.mediaDevices.getUserMedia({
    audio: {
      mandatory: {
        chromeMediaSource: 'tab',
        chromeMediaSourceId: streamId,
      },
    },
    video: false,
  });

  mediaStream.getAudioTracks().forEach((track) => {
    track.onended = () => {
      if (running) {
        emitEvent('stopped_unexpectedly', { reason: 'track_ended' });
      }
    };
  });

  audioCtx = new AudioContext();
  if (audioCtx.state === 'suspended') {
    await audioCtx.resume();
  }

  sourceNode = audioCtx.createMediaStreamSource(mediaStream);

  // Track 1: Original audio pass-through with independent 0% - 100% gain
  originalGain = audioCtx.createGain();
  sourceNode.connect(originalGain);
  originalGain.connect(audioCtx.destination);

  // Track 2: Translated dubbing track with 0% - 200% gain + gentle anti-clipping limiter
  dubGain = audioCtx.createGain();
  dubLimiter = audioCtx.createDynamicsCompressor();
  dubLimiter.threshold.value = -2;
  dubLimiter.knee.value = 6;
  dubLimiter.ratio.value = 12;
  dubLimiter.attack.value = 0.003;
  dubLimiter.release.value = 0.1;
  dubAnalyser = audioCtx.createAnalyser();
  dubAnalyser.fftSize = 256;

  dubGain.connect(dubLimiter);
  dubLimiter.connect(dubAnalyser);
  dubAnalyser.connect(audioCtx.destination);

  // Raw lossless tap BEFORE originalGain so 0% original mute STILL feeds 100% lossless audio to ASR!
  processorNode = audioCtx.createScriptProcessor(4096, 2, 1);
  silentSink = audioCtx.createGain();
  silentSink.gain.value = 0;

  processorNode.onaudioprocess = (ev) => {
    if (!running) return;
    const ch0 = ev.inputBuffer.getChannelData(0);
    const ch1 = ev.inputBuffer.numberOfChannels > 1 ? ev.inputBuffer.getChannelData(1) : ch0;
    const mono = new Float32Array(ch0.length);
    for (let i = 0; i < ch0.length; i++) {
      mono[i] = (ch0[i] + ch1[i]) * 0.5;
    }
    const mono16k = downsampleLinear(mono, audioCtx.sampleRate, TARGET_SR);
    processAudioFrame(mono16k);
  };

  sourceNode.connect(processorNode);
  processorNode.connect(silentSink);
  silentSink.connect(audioCtx.destination);

  running = true;
  applyGainImmediate(false);
  connectWebSocket();

  const dubTimeBuf = new Uint8Array(dubAnalyser.fftSize);
  meterTimer = setInterval(() => {
    if (!running || !dubAnalyser) return;
    dubAnalyser.getByteTimeDomainData(dubTimeBuf);
    let dubSumSq = 0;
    for (let i = 0; i < dubTimeBuf.length; i++) {
      const v = (dubTimeBuf[i] - 128) / 128;
      dubSumSq += v * v;
    }
    const dubRms = Math.sqrt(dubSumSq / dubTimeBuf.length);
    emitEvent('levels', {
      originalLevel: Math.min(100, Math.round(latestOrigRms * 320)),
      dubLevel: Math.min(100, Math.round(dubRms * 260)),
      speaking: inSpeech,
      dubbing: isPlayingDub,
      queueSize: dubQueue.length,
    });
  }, 110);
}

async function stopCapture() {
  running = false;
  if (meterTimer) {
    clearInterval(meterTimer);
    meterTimer = null;
  }
  if (wsReconnectTimer) {
    clearTimeout(wsReconnectTimer);
    wsReconnectTimer = null;
  }
  if (unduckTimer) {
    clearTimeout(unduckTimer);
    unduckTimer = null;
  }
  if (sampleCapture) {
    sampleCapture.reject(new Error('同传已停止，音色采集已取消'));
    sampleCapture = null;
  }
  dubQueue.length = 0;
  try {
    currentDubSource?.stop();
  } catch {
    // ignore
  }
  currentDubSource = null;
  isPlayingDub = false;

  for (const s of livePcmSources) {
    try {
      s.stop();
    } catch {
      // ignore
    }
  }
  livePcmSources.clear();
  livePcmActiveCount = 0;
  nextPcmPlayTime = 0;
  liveStreamBuf = [];
  liveStreamSamples = 0;
  lastActiveVoiceMs = 0;

  if (ws) {
    try {
      ws.close();
    } catch {
      // ignore
    }
    ws = null;
  }
  try {
    processorNode?.disconnect();
    sourceNode?.disconnect();
    originalGain?.disconnect();
    dubGain?.disconnect();
    dubLimiter?.disconnect();
    dubAnalyser?.disconnect();
    silentSink?.disconnect();
  } catch {
    // ignore
  }
  processorNode = null;
  sourceNode = null;
  originalGain = null;
  dubGain = null;
  dubLimiter = null;
  dubAnalyser = null;
  silentSink = null;

  if (mediaStream) {
    mediaStream.getTracks().forEach((t) => t.stop());
    mediaStream = null;
  }
  if (audioCtx) {
    await audioCtx.close().catch(() => {});
    audioCtx = null;
  }

  preRollChunks = [];
  preRollLen = 0;
  speechChunks = [];
  speechLen = 0;
  inSpeech = false;
  silenceSamples = 0;
}

async function captureSpeakerSample(durationSec = 8, name = '当前视频说话人') {
  if (!running) throw new Error('请先开始同传后再采集当前视频说话人音色');
  if (sampleCapture) throw new Error('正在采集中，请稍候完成');

  const clampedSec = Math.max(4, Math.min(15, Number(durationSec) || 8));
  const wavBase64 = await new Promise((resolve, reject) => {
    sampleCapture = {
      chunks: [],
      collected: 0,
      targetSamples: Math.round(TARGET_SR * clampedSec),
      resolve,
      reject,
    };
  });

  const res = await fetch(`${SERVER_HTTP}/api/cloned-voices`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name,
      audioBase64: wavBase64,
      ext: 'wav',
      source: 'tab-capture',
    }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || '保存参考音色失败');
  return data.voice;
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.target !== 'offscreen') return false;

  (async () => {
    switch (msg.type) {
      case 'OFFSCREEN_START':
        await startCapture(msg.streamId, msg.audio);
        sendResponse({ ok: true });
        return;

      case 'OFFSCREEN_STOP':
        await stopCapture();
        sendResponse({ ok: true });
        return;

      case 'OFFSCREEN_UPDATE_AUDIO':
        audioConfig = { ...audioConfig, ...msg.audio };
        applyGainImmediate(isPlayingDub);
        sendResponse({ ok: true });
        return;

      case 'OFFSCREEN_CAPTURE_SAMPLE': {
        const voice = await captureSpeakerSample(msg.durationSec, msg.name);
        sendResponse({ ok: true, voice });
        return;
      }

      default:
        sendResponse({ ok: false, error: 'Unknown offscreen message' });
    }
  })().catch((err) => {
    sendResponse({ ok: false, error: err.message || String(err) });
  });

  return true;
});
