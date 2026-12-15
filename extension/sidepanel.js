const SERVER_HTTP = 'http://127.0.0.1:18765';

const $ = (id) => document.getElementById(id);

let serverOnline = false;
let config = null;
let session = { running: false, tabId: null, tabTitle: '' };
let languages = { sourceLanguages: [], targetLanguages: [] };
let edgeVoices = [];
let clonedVoices = [];
let transcripts = [];
let previewAudioEl = null;

function showToast(message, isError = false) {
  const el = $('toast');
  el.textContent = message;
  el.classList.toggle('error', isError);
  el.classList.remove('hidden');
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => el.classList.add('hidden'), isError ? 5000 : 2800);
}

async function apiFetch(path, options = {}) {
  const res = await fetch(`${SERVER_HTTP}${path}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function setServerStatus(online, text) {
  serverOnline = online;
  const dot = $('serverDot');
  dot.classList.toggle('online', online);
  dot.classList.toggle('offline', !online);
  $('serverStatusText').textContent = text;
}

function updateAsrBanner(status) {
  const banner = $('asrBanner');
  if (!status || status.status === 'idle' || status.status === 'ready') {
    banner.classList.add('hidden');
    return;
  }
  banner.classList.remove('hidden');
  $('asrBannerText').textContent = status.message || '正在处理本地模型...';
  $('asrProgressFill').style.width = `${status.progress || 0}%`;
}

function updateSessionUi() {
  const btn = $('toggleSessionBtn');
  btn.textContent = session.running ? '停止同传' : '开始同传';
  btn.classList.toggle('running', session.running);
  $('activeTabBadge').textContent = session.running
    ? session.tabTitle || '正在捕获网页'
    : '未捕获网页';
}

function syncAudioControlsFromConfig() {
  if (!config) return;
  const a = config.audio || {};
  const origPct = Math.round((a.originalVolume ?? 0.2) * 100);
  const dubPct = Math.round((a.dubVolume ?? 1.0) * 100);
  $('origVolSlider').value = String(origPct);
  $('origVolLabel').textContent = `${origPct}%`;
  $('muteOrigQuickBtn').classList.toggle('active', origPct === 0);
  $('muteOrigQuickBtn').textContent = origPct === 0 ? '恢复原声' : '0% 静音';

  $('dubVolSlider').value = String(dubPct);
  $('dubVolLabel').textContent = `${dubPct}%`;
  $('autoDuckingToggle').checked = a.autoDucking !== false;
  $('catchupSpeedToggle').checked = a.catchupSpeed !== false;
  $('duckLevelSelect').value = String(a.duckLevel ?? 0.1);
  $('playbackDelaySelect').value = a.playbackDelay || '1s';

  const s = config.subtitle || {};
  $('subEnabledToggle').checked = s.enabled !== false;
  $('subBilingualToggle').checked = s.bilingual !== false;
  $('subFontSizeSlider').value = String(s.fontSize || 18);
  $('subFontSizeLabel').textContent = `${s.fontSize || 18}px`;
}

function syncSettingsFormFromConfig() {
  if (!config) return;
  const mode = config.mode || 'pipeline';
  $('modeGeminiBtn').classList.toggle('active', mode === 'gemini-live');
  $('modePipelineBtn').classList.toggle('active', mode !== 'gemini-live');

  $('geminiApiKeyInput').value = config.geminiLive?.apiKey || '';
  $('geminiModelSelect').value = config.geminiLive?.model || 'gemini-4-live-translate';
  $('geminiVoiceModeSelect').value = config.geminiLive?.voiceMode || 'replicate';
  $('geminiPresetVoiceSelect').value = config.geminiLive?.presetVoice || 'Puck';
  $('geminiEchoTargetToggle').checked = Boolean(config.geminiLive?.echoTargetLanguage);

  $('sourceLangSelect').value = config.sourceLang || 'auto';
  $('targetLangSelect').value = config.targetLang || 'zh-CN';
  $('ttsProviderQuickSelect').value = config.tts?.provider || 'edge-tts';

  const rateNum = parseInt(String(config.tts?.rate || '+10%').replace('%', ''), 10) || 0;
  $('rateSlider').value = String(rateNum);
  $('rateLabel').textContent = `${rateNum >= 0 ? '+' : ''}${rateNum}%`;

  // ASR
  $('asrProviderSelect').value = config.asr?.provider || 'local-whisper';
  $('asrLocalModelSelect').value = config.asr?.localModel || 'Xenova/whisper-base';
  $('asrHfMirrorInput').value = config.asr?.hfMirror || '';
  $('asrBaseUrlInput').value = config.asr?.baseUrl || 'https://api.groq.com/openai/v1';
  $('asrApiKeyInput').value = config.asr?.apiKey || '';
  $('asrModelInput').value = config.asr?.model || 'whisper-large-v3-turbo';

  // Translator
  $('transProviderSelect').value = config.translator?.provider || 'free-google';
  $('transBaseUrlInput').value = config.translator?.baseUrl || 'https://api.deepseek.com/v1';
  $('transApiKeyInput').value = config.translator?.apiKey || '';
  $('transModelInput').value = config.translator?.model || 'deepseek-chat';
  $('hotwordsInput').value = config.translator?.hotwords || '';

  // TTS advanced
  $('ttsApiKeyInput').value = config.tts?.apiKey || '';
  $('ttsBaseUrlInput').value = config.tts?.baseUrl || 'https://api.siliconflow.cn/v1';
  $('ttsModelInput').value = config.tts?.model || 'FunAudioLLM/CosyVoice2-0.5B';
  $('customCloneUrlInput').value = config.tts?.customCloneUrl || 'http://127.0.0.1:9880/tts';
  $('customCloneModeSelect').value = config.tts?.customCloneMode || 'gpt-sovits';

  toggleConditionalFields();
}

function toggleConditionalFields() {
  const mode = config?.mode || 'pipeline';
  const isGemini = mode === 'gemini-live';
  $('geminiQuickControls').classList.toggle('hidden', !isGemini);
  $('pipelineQuickControls').classList.toggle('hidden', isGemini);
  $('sourceLangField').classList.toggle('hidden', isGemini);
  $('geminiKeyNotice').classList.toggle('hidden', !isGemini || Boolean(config?.geminiLive?.apiKey?.trim()));
  $('geminiPresetVoiceRow').classList.toggle('hidden', $('geminiVoiceModeSelect').value !== 'preset');

  const ttsProvider = $('ttsProviderQuickSelect').value;
  const isCloneProvider = ['siliconflow-cosyvoice', 'custom-clone', 'elevenlabs'].includes(ttsProvider);
  $('edgeVoiceRow').classList.toggle('hidden', ttsProvider !== 'edge-tts');
  $('clonedVoiceQuickRow').classList.toggle('hidden', !isCloneProvider);

  const asrProvider = $('asrProviderSelect').value;
  $('asrLocalFields').classList.toggle('hidden', asrProvider !== 'local-whisper');
  $('asrApiFields').classList.toggle('hidden', asrProvider === 'local-whisper');

  const transProvider = $('transProviderSelect').value;
  $('transApiFields').classList.toggle('hidden', transProvider === 'free-google');
}

async function loadEdgeVoicesForTarget(targetLang, preferredVoice = '') {
  try {
    const data = await apiFetch(`/api/voices?lang=${encodeURIComponent(targetLang)}`);
    edgeVoices = data.voices || [];
    const sel = $('edgeVoiceSelect');
    sel.innerHTML = '';
    for (const v of edgeVoices) {
      const opt = document.createElement('option');
      opt.value = v.shortName;
      opt.textContent = v.label || v.shortName;
      sel.appendChild(opt);
    }
    const targetVoice =
      edgeVoices.find((v) => v.shortName === preferredVoice)?.shortName ||
      edgeVoices[0]?.shortName ||
      '';
    if (targetVoice) {
      sel.value = targetVoice;
      if (config && config.tts.voice !== targetVoice) {
        await patchConfig({ tts: { voice: targetVoice } });
      }
    }
  } catch (err) {
    console.warn('Failed to load Edge voices:', err.message);
  }
}

async function loadClonedVoices() {
  try {
    const data = await apiFetch('/api/cloned-voices');
    clonedVoices = data.voices || [];
    renderClonedVoices();
  } catch (err) {
    console.warn('Failed to load cloned voices:', err.message);
  }
}

function renderClonedVoices() {
  $('clonedCountBadge').textContent = `${clonedVoices.length} 个`;
  const quickSel = $('clonedVoiceQuickSelect');
  quickSel.innerHTML = '';
  if (clonedVoices.length === 0) {
    const opt = document.createElement('option');
    opt.value = '';
    opt.textContent = '暂无参考人声（请到「音色模仿」页采集或上传）';
    quickSel.appendChild(opt);
  } else {
    for (const v of clonedVoices) {
      const opt = document.createElement('option');
      opt.value = v.id;
      opt.textContent = `${v.name} (${Math.round((v.sizeBytes || 0) / 1024)} KB)`;
      quickSel.appendChild(opt);
    }
    if (config?.tts?.clonedVoiceId) {
      quickSel.value = config.tts.clonedVoiceId;
    }
  }

  const list = $('clonedVoiceList');
  list.innerHTML = '';
  if (clonedVoices.length === 0) {
    list.innerHTML = '<div class="empty-tip">尚未添加参考人声。可一键采集当前视频说话人，或上传 5–10 秒干声文件。</div>';
    return;
  }

  for (const v of clonedVoices) {
    const isSelected = config?.tts?.clonedVoiceId === v.id;
    const item = document.createElement('div');
    item.className = `voice-item${isSelected ? ' selected' : ''}`;
    item.innerHTML = `
      <div class="voice-item-top">
        <span class="voice-item-name">${escapeHtml(v.name)}</span>
        <div class="inline-gap">
          <button class="chip-btn" data-act="play" data-id="${v.id}">听原声</button>
          <button class="chip-btn ${isSelected ? 'active' : ''}" data-act="use" data-id="${v.id}">${isSelected ? '已选用' : '选用'}</button>
          <button class="chip-btn" data-act="del" data-id="${v.id}">删除</button>
        </div>
      </div>
      <div class="voice-item-meta">
        来源：${v.source === 'tab-capture' ? '视频采集' : '本地上传'} · ${(v.sizeBytes / 1024).toFixed(0)} KB
        ${v.refText ? `<br/>参考文本：${escapeHtml(v.refText.slice(0, 60))}` : ''}
      </div>
    `;
    list.appendChild(item);
  }
}

function escapeHtml(str) {
  return String(str || '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function renderTranscripts() {
  const container = $('transcriptList');
  if (transcripts.length === 0) {
    container.innerHTML = '<div class="empty-tip">点击右上角「开始同传」后，实时识别与翻译记录将显示在这里。</div>';
    return;
  }
  container.innerHTML = '';
  for (const t of transcripts.slice(-80).reverse()) {
    const el = document.createElement('div');
    el.className = 'transcript-entry';
    const timeStr = new Date(t.timestamp || Date.now()).toLocaleTimeString();
    el.innerHTML = `
      <div class="transcript-meta">
        <span>${timeStr}</span>
        <span>${t.latencyMs ? `${t.latencyMs} ms` : '处理中...'}</span>
      </div>
      <div class="transcript-trans">${escapeHtml(t.translatedText || '正在翻译…')}</div>
      <div class="transcript-src">${escapeHtml(t.sourceText || '')}</div>
    `;
    container.appendChild(el);
  }
}

async function patchConfig(patch) {
  config = await apiFetch('/api/config', {
    method: 'POST',
    body: JSON.stringify(patch),
  });
  return config;
}

async function pushAudioUpdate(partialAudio) {
  if (config) {
    config.audio = { ...config.audio, ...partialAudio };
  }
  await chrome.runtime.sendMessage({
    type: 'UPDATE_AUDIO_CONFIG',
    audio: partialAudio,
  }).catch(() => {});
  if (serverOnline) {
    patchConfig({ audio: partialAudio }).catch(() => {});
  }
}

async function pushSubtitleUpdate(partialSub) {
  if (config) {
    config.subtitle = { ...config.subtitle, ...partialSub };
  }
  await chrome.runtime.sendMessage({
    type: 'UPDATE_SUBTITLE_CONFIG',
    subtitle: partialSub,
  }).catch(() => {});
  if (serverOnline) {
    patchConfig({ subtitle: partialSub }).catch(() => {});
  }
}

async function playBase64Audio(base64, mimeType = 'audio/mpeg') {
  if (previewAudioEl) {
    previewAudioEl.pause();
    previewAudioEl = null;
  }
  previewAudioEl = new Audio(`data:${mimeType};base64,${base64}`);
  previewAudioEl.volume = Math.min(1, config?.audio?.dubVolume ?? 1);
  await previewAudioEl.play();
}

async function init() {
  // Tab switching
  document.querySelectorAll('.tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.tab').forEach((b) => b.classList.remove('active'));
      document.querySelectorAll('.panel').forEach((p) => p.classList.remove('active'));
      btn.classList.add('active');
      $(`tab-${btn.dataset.tab}`).classList.add('active');
    });
  });

  // Load current extension session state
  const sessRes = await chrome.runtime.sendMessage({ type: 'GET_SESSION_STATE' }).catch(() => null);
  if (sessRes?.ok && sessRes.session) {
    session = sessRes.session;
    updateSessionUi();
  }

  // Connect to local server
  try {
    const [health, langData] = await Promise.all([
      apiFetch('/api/health'),
      apiFetch('/api/languages'),
    ]);
    config = health.config;
    languages = langData;
    setServerStatus(true, '本地引擎在线 (127.0.0.1:18765)');
    updateAsrBanner(health.asrStatus);

    // Populate language dropdowns
    $('sourceLangSelect').innerHTML = languages.sourceLanguages
      .map((l) => `<option value="${l.code}">${l.label}</option>`)
      .join('');
    $('targetLangSelect').innerHTML = languages.targetLanguages
      .map((l) => `<option value="${l.code}">${l.label}</option>`)
      .join('');

    syncAudioControlsFromConfig();
    syncSettingsFormFromConfig();
    await Promise.all([
      loadEdgeVoicesForTarget(config.targetLang, config.tts?.voice),
      loadClonedVoices(),
    ]);
  } catch {
    setServerStatus(false, '本地引擎未启动：请先在终端运行 npm start');
    showToast('本地同传引擎未启动，请先在项目目录运行 ./start.sh 或 npm start', true);
  }
}

// Start / Stop live translation
$('toggleSessionBtn').addEventListener('click', async () => {
  if (!session.running && !serverOnline) {
    await init();
    if (!serverOnline) return;
  }

  try {
    if (session.running) {
      const res = await chrome.runtime.sendMessage({ type: 'STOP_SESSION' });
      if (!res?.ok) throw new Error(res?.error || '停止失败');
      session = res.session;
      updateSessionUi();
      showToast('已停止同声传译');
    } else {
      const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      const res = await chrome.runtime.sendMessage({
        type: 'START_SESSION',
        tabId: tab?.id,
        audio: config?.audio,
        subtitle: config?.subtitle,
      });
      if (!res?.ok) throw new Error(res?.error || '启动捕获失败');
      session = res.session;
      updateSessionUi();
      showToast('同声传译已开启！请播放网页视频');
    }
  } catch (err) {
    showToast(err.message, true);
  }
});

// Dual-track volume & mixer controls
$('origVolSlider').addEventListener('input', (e) => {
  const pct = Number(e.target.value);
  $('origVolLabel').textContent = `${pct}%`;
  $('muteOrigQuickBtn').classList.toggle('active', pct === 0);
  $('muteOrigQuickBtn').textContent = pct === 0 ? '恢复原声' : '0% 静音';
  pushAudioUpdate({ originalVolume: pct / 100 });
});

$('muteOrigQuickBtn').addEventListener('click', () => {
  const cur = Number($('origVolSlider').value);
  const next = cur === 0 ? 20 : 0;
  $('origVolSlider').value = String(next);
  $('origVolLabel').textContent = `${next}%`;
  $('muteOrigQuickBtn').classList.toggle('active', next === 0);
  $('muteOrigQuickBtn').textContent = next === 0 ? '恢复原声' : '0% 静音';
  pushAudioUpdate({ originalVolume: next / 100 });
});

$('dubVolSlider').addEventListener('input', (e) => {
  const pct = Number(e.target.value);
  $('dubVolLabel').textContent = `${pct}%`;
  pushAudioUpdate({ dubVolume: pct / 100 });
});

$('autoDuckingToggle').addEventListener('change', (e) => {
  pushAudioUpdate({ autoDucking: e.target.checked });
});

$('catchupSpeedToggle').addEventListener('change', (e) => {
  pushAudioUpdate({ catchupSpeed: e.target.checked });
});

$('duckLevelSelect').addEventListener('change', (e) => {
  pushAudioUpdate({ duckLevel: Number(e.target.value) });
});

$('playbackDelaySelect').addEventListener('change', (e) => {
  pushAudioUpdate({ playbackDelay: e.target.value });
});

// Engine mode switcher (Gemini 4 Live Translate vs Free Modular Pipeline)
async function switchEngineMode(nextMode) {
  await patchConfig({ mode: nextMode });
  syncSettingsFormFromConfig();
  if (nextMode === 'gemini-live') {
    showToast(
      config?.geminiLive?.apiKey
        ? '已切换至 Gemini 4 Live 原生端到端同传（自动复刻原说话人音色）'
        : '已切换至 Gemini 4 Live 模式，请先填写 Google AI Studio API Key'
    );
  } else {
    showToast('已切换至免费三段式引擎（本地 Whisper / Edge-TTS）');
  }
}

$('modeGeminiBtn').addEventListener('click', () => switchEngineMode('gemini-live'));
$('modePipelineBtn').addEventListener('click', () => switchEngineMode('pipeline'));

$('gotoGeminiSettingsBtn').addEventListener('click', () => {
  document.querySelector('.tab[data-tab="settings"]')?.click();
  setTimeout(() => $('geminiApiKeyInput').focus(), 60);
});

$('geminiVoiceModeSelect').addEventListener('change', async (e) => {
  const voiceMode = e.target.value;
  toggleConditionalFields();
  await patchConfig({ geminiLive: { voiceMode } });
  showToast(voiceMode === 'replicate' ? '已设为原生实时复刻原说话人音色' : '已切换为 Gemini 预设音色');
});

$('geminiPresetVoiceSelect').addEventListener('change', async (e) => {
  await patchConfig({ geminiLive: { presetVoice: e.target.value } });
  showToast(`已切换 Gemini 预设音色：${e.target.value}`);
});

$('testGeminiBtn').addEventListener('click', async () => {
  const apiKey = $('geminiApiKeyInput').value.trim();
  const model = $('geminiModelSelect').value;
  if (!apiKey) {
    showToast('请先粘贴 Google AI Studio API Key', true);
    return;
  }
  $('testGeminiBtn').disabled = true;
  $('testGeminiBtn').textContent = '测试中...';
  try {
    const res = await apiFetch('/api/gemini-live/test', {
      method: 'POST',
      body: JSON.stringify({
        targetLang: config?.targetLang || 'zh-CN',
        geminiLive: {
          apiKey,
          model,
          voiceMode: $('geminiVoiceModeSelect').value,
          presetVoice: $('geminiPresetVoiceSelect').value,
          echoTargetLanguage: $('geminiEchoTargetToggle').checked,
        },
      }),
    });
    await patchConfig({
      mode: 'gemini-live',
      geminiLive: { apiKey, model },
    });
    syncSettingsFormFromConfig();
    showToast(`✅ 连接成功！${res.model} 已就绪并自动切换为原生同传模式`);
  } catch (err) {
    showToast(`连接失败：${err.message}`, true);
  } finally {
    $('testGeminiBtn').disabled = false;
    $('testGeminiBtn').textContent = '测试连接';
  }
});

// Hot language & voice switching
$('sourceLangSelect').addEventListener('change', async (e) => {
  await patchConfig({ sourceLang: e.target.value });
  showToast('已切换视频源语言');
});

$('targetLangSelect').addEventListener('change', async (e) => {
  const nextLang = e.target.value;
  const meta = languages.targetLanguages.find((l) => l.code === nextLang);
  await patchConfig({
    targetLang: nextLang,
    tts: meta?.defaultVoice ? { voice: meta.defaultVoice } : {},
  });
  await loadEdgeVoicesForTarget(nextLang, meta?.defaultVoice);
  showToast(`输出语言已切换为 ${meta?.label || nextLang}`);
});

$('ttsProviderQuickSelect').addEventListener('change', async (e) => {
  const provider = e.target.value;
  toggleConditionalFields();
  await patchConfig({ tts: { provider } });
  showToast('已切换语音合成引擎');
});

$('edgeVoiceSelect').addEventListener('change', async (e) => {
  await patchConfig({ tts: { voice: e.target.value } });
});

$('clonedVoiceQuickSelect').addEventListener('change', async (e) => {
  await patchConfig({ tts: { clonedVoiceId: e.target.value } });
  renderClonedVoices();
});

$('rateSlider').addEventListener('input', (e) => {
  const val = Number(e.target.value);
  const rateStr = `${val >= 0 ? '+' : ''}${val}%`;
  $('rateLabel').textContent = rateStr;
  patchConfig({ tts: { rate: rateStr } }).catch(() => {});
});

async function handlePreviewVoice() {
  try {
    showToast('正在合成试听语音...');
    const res = await apiFetch('/api/tts/preview', {
      method: 'POST',
      body: JSON.stringify({ targetLang: config?.targetLang }),
    });
    await playBase64Audio(res.audioBase64, res.mimeType);
  } catch (err) {
    showToast(`试听失败：${err.message}`, true);
  }
}

$('previewVoiceBtn').addEventListener('click', handlePreviewVoice);
$('previewClonedBtn').addEventListener('click', handlePreviewVoice);

// Voice cloning: capture 8s from current video tab
$('captureSpeakerBtn').addEventListener('click', async () => {
  const name = $('captureVoiceName').value.trim() || '当前视频说话人';
  const bar = $('captureProgressBar');
  const fill = $('captureProgressFill');
  bar.classList.remove('hidden');
  fill.style.width = '5%';
  $('captureSpeakerBtn').disabled = true;

  try {
    const res = await chrome.runtime.sendMessage({
      type: 'CAPTURE_SPEAKER_SAMPLE',
      durationSec: 8,
      name,
    });
    if (!res?.ok) throw new Error(res?.error || '采集失败');
    await patchConfig({ tts: { clonedVoiceId: res.voice.id } });
    await loadClonedVoices();
    showToast(`已采集并保存说话人音色「${res.voice.name}」`);
  } catch (err) {
    showToast(err.message, true);
  } finally {
    $('captureSpeakerBtn').disabled = false;
    setTimeout(() => bar.classList.add('hidden'), 600);
  }
});

// Voice cloning: upload local file
$('uploadVoiceBtn').addEventListener('click', async () => {
  const file = $('uploadVoiceFile').files?.[0];
  if (!file) {
    showToast('请先选择一个 .wav 或 .mp3 参考音频文件', true);
    return;
  }
  const name = $('uploadVoiceName').value.trim() || file.name.replace(/\.[^.]+$/, '');
  const refText = $('uploadVoiceRefText').value.trim();
  const ext = (file.name.split('.').pop() || 'wav').toLowerCase();

  try {
    const arrayBuf = await file.arrayBuffer();
    const bytes = new Uint8Array(arrayBuf);
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
    }
    const audioBase64 = btoa(binary);
    const res = await apiFetch('/api/cloned-voices', {
      method: 'POST',
      body: JSON.stringify({ name, audioBase64, ext, refText, source: 'upload' }),
    });
    await patchConfig({ tts: { clonedVoiceId: res.voice.id } });
    await loadClonedVoices();
    $('uploadVoiceName').value = '';
    $('uploadVoiceFile').value = '';
    $('uploadVoiceRefText').value = '';
    showToast(`已保存参考音色「${res.voice.name}」`);
  } catch (err) {
    showToast(`上传失败：${err.message}`, true);
  }
});

// Cloned voice card actions
$('clonedVoiceList').addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-act]');
  if (!btn) return;
  const act = btn.dataset.act;
  const id = btn.dataset.id;

  try {
    if (act === 'play') {
      if (previewAudioEl) previewAudioEl.pause();
      previewAudioEl = new Audio(`${SERVER_HTTP}/api/cloned-voices/${encodeURIComponent(id)}/audio`);
      await previewAudioEl.play();
    } else if (act === 'use') {
      await patchConfig({ tts: { clonedVoiceId: id } });
      renderClonedVoices();
      showToast('已设为当前模仿音色（请在主控台切换至克隆引擎生效）');
    } else if (act === 'del') {
      await apiFetch(`/api/cloned-voices/${encodeURIComponent(id)}`, { method: 'DELETE' });
      if (config?.tts?.clonedVoiceId === id) {
        await patchConfig({ tts: { clonedVoiceId: '' } });
      }
      await loadClonedVoices();
      showToast('已删除参考音色');
    }
  } catch (err) {
    showToast(err.message, true);
  }
});

// Subtitle settings & export
$('subEnabledToggle').addEventListener('change', (e) => {
  pushSubtitleUpdate({ enabled: e.target.checked });
});

$('subBilingualToggle').addEventListener('change', (e) => {
  pushSubtitleUpdate({ bilingual: e.target.checked });
});

$('subFontSizeSlider').addEventListener('input', (e) => {
  const size = Number(e.target.value);
  $('subFontSizeLabel').textContent = `${size}px`;
  pushSubtitleUpdate({ fontSize: size });
});

$('clearTranscriptBtn').addEventListener('click', () => {
  transcripts = [];
  renderTranscripts();
});

$('exportTxtBtn').addEventListener('click', () => {
  if (transcripts.length === 0) {
    showToast('暂无字幕记录可导出', true);
    return;
  }
  const content = transcripts
    .map((t) => `[${new Date(t.timestamp || Date.now()).toLocaleTimeString()}]\n译: ${t.translatedText}\n原: ${t.sourceText}\n`)
    .join('\n');
  const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `surfing-transcript-${Date.now()}.txt`;
  a.click();
  URL.revokeObjectURL(url);
});

// Engine & hotwords settings
$('asrProviderSelect').addEventListener('change', () => {
  toggleConditionalFields();
  if ($('asrProviderSelect').value === 'groq' && !$('asrBaseUrlInput').value) {
    $('asrBaseUrlInput').value = 'https://api.groq.com/openai/v1';
    $('asrModelInput').value = 'whisper-large-v3-turbo';
  }
});
$('transProviderSelect').addEventListener('change', toggleConditionalFields);

$('preloadAsrBtn').addEventListener('click', async () => {
  try {
    await patchConfig({
      asr: {
        localModel: $('asrLocalModelSelect').value,
        hfMirror: $('asrHfMirrorInput').value.trim(),
      },
    });
    await apiFetch('/api/asr/preload', {
      method: 'POST',
      body: JSON.stringify({
        localModel: $('asrLocalModelSelect').value,
        hfMirror: $('asrHfMirrorInput').value.trim(),
      }),
    });
    showToast('已开始后台下载/加载本地 Whisper 模型，请留意顶部进度条');
  } catch (err) {
    showToast(err.message, true);
  }
});

$('saveSettingsBtn').addEventListener('click', async () => {
  try {
    await patchConfig({
      geminiLive: {
        apiKey: $('geminiApiKeyInput').value.trim(),
        model: $('geminiModelSelect').value,
        voiceMode: $('geminiVoiceModeSelect').value,
        presetVoice: $('geminiPresetVoiceSelect').value,
        echoTargetLanguage: $('geminiEchoTargetToggle').checked,
      },
      asr: {
        provider: $('asrProviderSelect').value,
        localModel: $('asrLocalModelSelect').value,
        hfMirror: $('asrHfMirrorInput').value.trim(),
        baseUrl: $('asrBaseUrlInput').value.trim(),
        apiKey: $('asrApiKeyInput').value.trim(),
        model: $('asrModelInput').value.trim(),
      },
      translator: {
        provider: $('transProviderSelect').value,
        baseUrl: $('transBaseUrlInput').value.trim(),
        apiKey: $('transApiKeyInput').value.trim(),
        model: $('transModelInput').value.trim(),
        hotwords: $('hotwordsInput').value,
      },
      tts: {
        apiKey: $('ttsApiKeyInput').value.trim(),
        baseUrl: $('ttsBaseUrlInput').value.trim(),
        model: $('ttsModelInput').value.trim(),
        customCloneUrl: $('customCloneUrlInput').value.trim(),
        customCloneMode: $('customCloneModeSelect').value,
      },
    });
    syncSettingsFormFromConfig();
    showToast('引擎与热词设置已保存，立即生效');
  } catch (err) {
    showToast(`保存失败：${err.message}`, true);
  }
});

// Live events from background / offscreen
chrome.runtime.onMessage.addListener((msg) => {
  if (!msg) return;
  if (msg.type === 'SESSION_STATE' && msg.session) {
    session = msg.session;
    updateSessionUi();
  } else if (msg.type === 'AUDIO_CONFIG_SYNC' && msg.audio) {
    if (config) config.audio = { ...config.audio, ...msg.audio };
    syncAudioControlsFromConfig();
  } else if (msg.type === 'SUBTITLE_CONFIG_SYNC' && msg.subtitle) {
    if (config) config.subtitle = { ...config.subtitle, ...msg.subtitle };
    syncAudioControlsFromConfig();
  } else if (msg.type === 'LIVE_EVENT') {
    const { event, payload } = msg;
    if (event === 'levels' && payload) {
      $('origMeter').style.width = `${payload.originalLevel || 0}%`;
      $('dubMeter').style.width = `${payload.dubLevel || 0}%`;
    } else if (event === 'asr_status') {
      updateAsrBanner(payload);
    } else if (event === 'gemini_status' && payload?.message) {
      $('geminiLiveStatusHint').textContent = payload.message;
    } else if (event === 'latency' && payload?.latencyMs) {
      $('latencyBadge').textContent = `${payload.latencyMs} ms`;
    } else if (event === 'sample_progress' && payload) {
      $('captureProgressFill').style.width = `${payload.percent || 0}%`;
    } else if (event === 'subtitle' && payload) {
      if (payload.latencyMs) {
        $('latencyBadge').textContent = `${payload.latencyMs} ms`;
      }
      const existingIdx = transcripts.findIndex((t) => t.id === payload.id);
      if (existingIdx >= 0) {
        transcripts[existingIdx] = { ...transcripts[existingIdx], ...payload };
      } else {
        transcripts.push(payload);
      }
      renderTranscripts();
    } else if (event === 'pipeline_error' && payload?.message) {
      showToast(payload.message, true);
    }
  }
});

init();
