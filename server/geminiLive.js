import { GoogleGenAI, Modality } from '@google/genai';

function extractSampleRate(mimeType, fallback = 24000) {
  if (!mimeType) return fallback;
  const match = String(mimeType).match(/rate=(\d+)/i);
  return match ? Number(match[1]) : fallback;
}

function visualUnits(str) {
  let u = 0;
  for (let i = 0; i < str.length; i++) {
    u += str.charCodeAt(i) > 0x2e80 ? 2 : 1;
  }
  return u;
}

function trimOldSentences(text, maxUnits = 160) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (visualUnits(clean) <= maxUnits) return clean;
  // Walk backwards keeping at most maxUnits
  let units = 0;
  let cutIdx = 0;
  for (let i = clean.length - 1; i >= 0; i--) {
    units += clean.charCodeAt(i) > 0x2e80 ? 2 : 1;
    if (units > maxUnits) {
      cutIdx = i + 1;
      break;
    }
  }
  let tail = clean.slice(cutIdx).trim();
  const sentenceBreak = tail.match(/^[^.!?。！？]{0,40}[.!?。！？]\s+/);
  if (sentenceBreak && tail.length - sentenceBreak[0].length >= 10) {
    tail = tail.slice(sentenceBreak[0].length).trim();
  } else if (/^[a-zA-Z0-9]/.test(tail) && cutIdx > 0 && /[a-zA-Z0-9]/.test(clean[cutIdx - 1])) {
    const sp = tail.indexOf(' ');
    if (sp > 0 && sp < 18) tail = tail.slice(sp + 1).trim();
  }
  return tail;
}

function splitCompletedSentence(text) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return { completed: '', remainder: '' };

  // 1. Check for a strong sentence terminator (. ! ? 。 ！ ？) once we have meaningful content
  const units = visualUnits(clean);
  if (units >= 20) {
    const m = clean.match(/^(.*?[。！？!?]|\S.*?[.!?](?=\s|$))\s*(.*)$/);
    if (m && visualUnits(m[1]) >= 16) {
      // Only flush when either another word already started OR sentence is fairly full (>= 24 units)
      if (m[2].length > 0 || visualUnits(m[1]) >= 24) {
        return { completed: m[1].trim(), remainder: m[2].trim() };
      }
    }
  }

  // 2. Fallback: if speaker talks non-stop without strong punctuation (> 96 visual units ~= 48 CJK chars),
  //    cleanly split at the last clause punctuation or space so subtitles NEVER grow unbounded!
  if (units > 96) {
    const clauseMatch = clean.match(/^(.+[，,、；;：:\s])([^\s，,、；;：:]{2,})$/);
    if (clauseMatch && visualUnits(clauseMatch[1]) >= 40) {
      return { completed: clauseMatch[1].trim(), remainder: clauseMatch[2].trim() };
    }
    return { completed: clean, remainder: '' };
  }

  return { completed: '', remainder: clean };
}

function keepTrailingClause(sourceText) {
  const clean = String(sourceText || '').trim();
  if (!clean) return '';
  // If source already ends with a sentence terminator, clear completely for the next sentence
  if (/[.!?。！？]\s*$/.test(clean)) return '';
  // Otherwise keep only the last unfinished clause after the final sentence terminator
  const lastEnd = Math.max(
    clean.lastIndexOf('. '),
    clean.lastIndexOf('! '),
    clean.lastIndexOf('? '),
    clean.lastIndexOf('。'),
    clean.lastIndexOf('！'),
    clean.lastIndexOf('？')
  );
  if (lastEnd >= 0 && lastEnd + 1 < clean.length) {
    return clean.slice(lastEnd + 1).trim();
  }
  return '';
}

function buildSystemInstruction(config) {
  const hotwords = (config.translator?.hotwords || '').trim();
  const parts = [
    'You are a real-time simultaneous interpreter for online video watching.',
    'Translate spoken content accurately, naturally, and concisely in real time without adding commentary.',
  ];
  if (hotwords) {
    parts.push(`Prefer these domain glossary / terminology mappings:\n${hotwords}`);
  }
  return parts.join('\n');
}

function buildLiveConnectConfig(config) {
  const gl = config.geminiLive || {};
  const liveConfig = {
    responseModalities: [Modality.AUDIO],
    inputAudioTranscription: {},
    outputAudioTranscription: {},
    translationConfig: {
      targetLanguageCode: config.targetLang || 'zh-CN',
      echoTargetLanguage: Boolean(gl.echoTargetLanguage),
    },
    systemInstruction: buildSystemInstruction(config),
  };

  if (gl.voiceMode === 'preset' && gl.presetVoice) {
    liveConfig.speechConfig = {
      voiceConfig: {
        prebuiltVoiceConfig: {
          voiceName: gl.presetVoice,
        },
      },
    };
  }

  return liveConfig;
}

/**
 * Quick handshake verification for API key & model accessibility without sending audio.
 */
export async function testGeminiLiveConnection(config) {
  const gl = config.geminiLive || {};
  const apiKey = (gl.apiKey || '').trim();
  if (!apiKey) {
    throw new Error('请先填写 Google AI Studio 的 Gemini API Key');
  }

  const model = (gl.model || 'gemini-4-live-translate').trim();
  const ai = new GoogleGenAI({
    apiKey,
    httpOptions: { apiVersion: 'v1beta' },
  });

  let session = null;
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('连接 Gemini Live API 超时（请检查网络/代理）')), 15000);
      let settled = false;
      const done = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) reject(err);
        else resolve();
      };

      ai.live
        .connect({
          model,
          config: buildLiveConnectConfig(config),
          callbacks: {
            onopen: () => {},
            onmessage: (msg) => {
              if (msg?.setupComplete) {
                done(null);
              }
            },
            onerror: (err) => {
              done(new Error(err?.message || 'Gemini Live WebSocket 连接失败'));
            },
            onclose: (ev) => {
              if (!settled) {
                done(new Error(`连接已关闭 (${ev?.code || 'unknown'}): ${ev?.reason || '请检查 API Key 或模型权限'}`));
              }
            },
          },
        })
        .then((s) => {
          session = s;
        })
        .catch((err) => done(err));
    });
    return { ok: true, model };
  } finally {
    try {
      session?.close();
    } catch {
      // ignore
    }
  }
}

/**
 * Persistent bidirectional bridge between a browser WebSocket client and Gemini Live Translate.
 */
export class GeminiLiveBridge {
  constructor(getConfig, emitToClient) {
    this.getConfig = getConfig;
    this.emitToClient = emitToClient;
    this.session = null;
    this.connectingPromise = null;
    this.ready = false;
    this.closed = false;

    this.turnId = 1;
    this.currentSourceText = '';
    this.currentTranslatedText = '';
    this.lastInputTime = 0;
    this.firstAudioLatencyReported = false;
    this.pendingChunks = [];
  }

  async ensureConnected() {
    if (this.closed) return null;
    if (this.session && this.ready) return this.session;
    if (this.connectingPromise) return this.connectingPromise;

    const config = this.getConfig();
    const gl = config.geminiLive || {};
    const apiKey = (gl.apiKey || '').trim();
    if (!apiKey) {
      throw new Error('尚未填写 Gemini API Key：请在「引擎与热词」页填入 Google AI Studio Key 并保存');
    }

    const model = (gl.model || 'gemini-4-live-translate').trim();
    const ai = new GoogleGenAI({
      apiKey,
      httpOptions: { apiVersion: 'v1beta' },
    });

    this.emitToClient({
      type: 'gemini_status',
      status: 'connecting',
      message: `正在连接 ${model}...`,
    });

    this.connectingPromise = new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(new Error('连接 Gemini Live Translate 超时，请检查网络代理或 API Key'));
        }
      }, 15000);

      ai.live
        .connect({
          model,
          config: buildLiveConnectConfig(config),
          callbacks: {
            onopen: () => {},
            onmessage: (msg) => {
              if (msg?.setupComplete) {
                this.ready = true;
                this.flushPendingChunks();
                this.emitToClient({
                  type: 'gemini_status',
                  status: 'connected',
                  message: `已连接 ${model}（端到端原生同传中）`,
                });
                if (!settled) {
                  settled = true;
                  clearTimeout(timer);
                  resolve(this.session);
                }
                return;
              }
              this.handleServerMessage(msg);
            },
            onerror: (err) => {
              const errMsg = err?.message || 'Gemini Live API 连接异常';
              this.emitToClient({ type: 'pipeline_error', message: errMsg });
              if (!settled) {
                settled = true;
                clearTimeout(timer);
                reject(new Error(errMsg));
              }
            },
            onclose: (ev) => {
              const wasReady = this.ready;
              this.ready = false;
              this.session = null;
              if (!this.closed) {
                const reason = ev?.reason || `code=${ev?.code || 'closed'}`;
                this.emitToClient({
                  type: 'gemini_status',
                  status: 'disconnected',
                  message: wasReady ? `Gemini Live 会话空闲断开（有新语音将自动重连）` : `Gemini Live 连接关闭: ${reason}`,
                });
                if (!settled) {
                  settled = true;
                  clearTimeout(timer);
                  reject(new Error(`Gemini Live 连接关闭: ${reason}`));
                }
              }
            },
          },
        })
        .then((session) => {
          this.session = session;
          if (this.closed) {
            try {
              session.close();
            } catch {
              // ignore
            }
          }
        })
        .catch((err) => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            reject(err);
          }
        });
    }).finally(() => {
      this.connectingPromise = null;
    });

    return this.connectingPromise;
  }

  handleServerMessage(msg) {
    const sc = msg?.serverContent;
    if (!sc) return;

    // 1. Streaming translated audio chunks (24kHz Int16 PCM)
    if (sc.modelTurn?.parts) {
      for (const part of sc.modelTurn.parts) {
        if (part.inlineData?.data) {
          const mimeType = part.inlineData.mimeType || 'audio/pcm;rate=24000';
          const sampleRate = extractSampleRate(mimeType, 24000);
          let latencyMs = null;
          if (!this.firstAudioLatencyReported && this.lastInputTime > 0) {
            latencyMs = Math.min(9999, Math.max(80, Date.now() - this.lastInputTime));
            this.firstAudioLatencyReported = true;
          }
          this.emitToClient({
            type: 'live_pcm_chunk',
            id: this.turnId,
            sampleRate,
            mimeType,
            pcmInt16Base64: part.inlineData.data,
            latencyMs,
          });
        }
      }
    }

    // 2. Streaming bilingual transcriptions with automatic sentence roll-over
    //    (gemini-4-live-translate streams continuously without frequent turnComplete signals,
    //     so we segment at sentence boundaries to keep subtitles strictly 1-2 lines!)
    let transcriptChanged = false;
    const inText = sc.inputTranscription?.text || '';
    if (inText) {
      const needsSpace =
        this.currentSourceText &&
        /[a-zA-Z0-9.,!?;:]$/.test(this.currentSourceText) &&
        /^[a-zA-Z0-9]/.test(inText);
      this.currentSourceText = trimOldSentences(
        `${this.currentSourceText}${needsSpace ? ' ' : ''}${inText}`,
        160
      );
      transcriptChanged = true;
    }

    const outText = sc.outputTranscription?.text || '';
    if (outText) {
      this.currentTranslatedText += outText;
      transcriptChanged = true;
    }

    if (transcriptChanged) {
      const { completed, remainder } = splitCompletedSentence(this.currentTranslatedText);
      if (completed) {
        const srcSnapshot = this.currentSourceText.trim();
        this.emitToClient({
          type: 'live_subtitle',
          id: this.turnId,
          sourceText: srcSnapshot,
          translatedText: completed,
          pending: false,
          timestamp: Date.now(),
        });
        this.turnId += 1;
        this.currentTranslatedText = remainder;
        // Keep only the trailing unfinished clause of source text for the next sentence
        this.currentSourceText = keepTrailingClause(srcSnapshot);
      } else {
        this.emitToClient({
          type: 'live_subtitle',
          id: this.turnId,
          sourceText: this.currentSourceText.trim(),
          translatedText: this.currentTranslatedText.trim(),
          pending: !sc.turnComplete,
          timestamp: Date.now(),
        });
      }
    }

    // 3. Turn boundary -> finalize current subtitle entry and start a fresh turn ID
    if (sc.turnComplete || sc.generationComplete) {
      if (this.currentSourceText.trim() || this.currentTranslatedText.trim()) {
        this.emitToClient({
          type: 'live_subtitle',
          id: this.turnId,
          sourceText: this.currentSourceText.trim(),
          translatedText: this.currentTranslatedText.trim(),
          pending: false,
          timestamp: Date.now(),
        });
      }
      this.turnId += 1;
      this.currentSourceText = '';
      this.currentTranslatedText = '';
      this.firstAudioLatencyReported = false;
    }
  }

  flushPendingChunks() {
    if (!this.session || !this.ready || this.pendingChunks.length === 0) return;
    const batch = this.pendingChunks.splice(0, this.pendingChunks.length);
    for (const item of batch) {
      if (!this.firstAudioLatencyReported) {
        this.lastInputTime = Date.now();
      }
      this.session.sendRealtimeInput({
        audio: {
          data: item.pcmInt16Base64,
          mimeType: `audio/pcm;rate=${item.sampleRate}`,
        },
      });
    }
  }

  async sendAudioChunk(pcmInt16Base64, sampleRate = 16000) {
    if (this.closed) return;
    if (this.session && this.ready) {
      if (!this.firstAudioLatencyReported) {
        this.lastInputTime = Date.now();
      }
      this.session.sendRealtimeInput({
        audio: {
          data: pcmInt16Base64,
          mimeType: `audio/pcm;rate=${sampleRate}`,
        },
      });
      return;
    }

    // Buffer chunks in strict order while WebSocket handshake completes (cap at ~3s = 24 chunks)
    this.pendingChunks.push({ pcmInt16Base64, sampleRate });
    if (this.pendingChunks.length > 24) {
      this.pendingChunks.shift();
    }
    await this.ensureConnected();
    this.flushPendingChunks();
  }

  restart() {
    this.ready = false;
    this.pendingChunks.length = 0;
    if (this.session) {
      try {
        this.session.close();
      } catch {
        // ignore
      }
      this.session = null;
    }
    this.currentSourceText = '';
    this.currentTranslatedText = '';
    this.firstAudioLatencyReported = false;
    this.turnId += 1;
  }

  close() {
    this.closed = true;
    this.restart();
  }
}
