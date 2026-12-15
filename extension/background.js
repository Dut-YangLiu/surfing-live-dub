const OFFSCREEN_URL = chrome.runtime.getURL('offscreen.html');

let activeSession = {
  running: false,
  tabId: null,
  tabTitle: '',
  audio: {
    originalVolume: 0.2,
    dubVolume: 1.0,
    autoDucking: true,
    duckLevel: 0.1,
    playbackDelay: '1s',
    catchupSpeed: true,
  },
  subtitle: {
    enabled: true,
    bilingual: true,
    fontSize: 18,
    opacity: 0.84,
  },
};

// IMPORTANT: Keep openPanelOnActionClick=false so clicking the toolbar icon fires
// chrome.action.onClicked, which formally grants activeTab permission required by
// chrome.tabCapture.getMediaStreamId() in Chrome Manifest V3!
chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: false }).catch(() => {});

chrome.action.onClicked.addListener((tab) => {
  if (tab?.windowId && chrome.sidePanel?.open) {
    chrome.sidePanel.open({ windowId: tab.windowId }).catch(() => {});
  }
});

async function hasOffscreenDocument() {
  if (chrome.runtime.getContexts) {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
      documentUrls: [OFFSCREEN_URL],
    });
    return contexts.length > 0;
  }
  return false;
}

async function ensureOffscreenDocument() {
  if (await hasOffscreenDocument()) return;
  await chrome.offscreen.createDocument({
    url: 'offscreen.html',
    reasons: ['USER_MEDIA', 'AUDIO_PLAYBACK'],
    justification: 'Capture tab audio for real-time translation and dual-track volume mixing',
  });
}

async function closeOffscreenDocument() {
  if (await hasOffscreenDocument()) {
    await chrome.offscreen.closeDocument().catch(() => {});
  }
}

async function notifyContentTab(tabId, message) {
  if (!tabId) return;
  try {
    await chrome.tabs.sendMessage(tabId, message);
  } catch {
    // Content script may not be loaded on this tab yet; try injecting if http/https
    try {
      const tab = await chrome.tabs.get(tabId);
      if (tab?.url && /^https?:\/\//i.test(tab.url)) {
        await chrome.scripting.insertCSS({ target: { tabId }, files: ['content.css'] });
        await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
        await chrome.tabs.sendMessage(tabId, message);
      }
    } catch {
      // Ignore non-injectable pages
    }
  }
}

function broadcastRuntime(message) {
  chrome.runtime.sendMessage(message).catch(() => {});
}

async function startSession(tabId, audioConfig, subtitleConfig) {
  const tab = await chrome.tabs.get(tabId);
  if (!tab) {
    throw new Error('未找到当前活动标签页，请先点击视频网页后再重试');
  }
  if (tab.url && /^(chrome|chrome-extension|edge|devtools|about):/i.test(tab.url)) {
    throw new Error('请先切到一个普通网页（http/https 视频页面）再点击开始同传');
  }

  if (activeSession.running) {
    await stopSession();
  }

  const streamId = await new Promise((resolve, reject) => {
    chrome.tabCapture.getMediaStreamId({ targetTabId: tabId }, (id) => {
      if (chrome.runtime.lastError || !id) {
        const rawMsg = chrome.runtime.lastError?.message || '';
        if (/not been invoked|activeTab/i.test(rawMsg)) {
          reject(new Error('请先在当前视频页点击一次右上角 Surfing 扩展图标以授予音频权限，再点「开始同传」'));
        } else {
          reject(new Error(rawMsg || '无法获取标签页音频权限，请点击浏览器右上角扩展图标后重试'));
        }
      } else {
        resolve(id);
      }
    });
  });

  await ensureOffscreenDocument();

  if (audioConfig) activeSession.audio = { ...activeSession.audio, ...audioConfig };
  if (subtitleConfig) activeSession.subtitle = { ...activeSession.subtitle, ...subtitleConfig };
  activeSession.running = true;
  activeSession.tabId = tabId;
  activeSession.tabTitle = tab.title || tab.url;

  await chrome.runtime.sendMessage({
    target: 'offscreen',
    type: 'OFFSCREEN_START',
    streamId,
    tabId,
    audio: activeSession.audio,
  });

  await notifyContentTab(tabId, {
    type: 'SESSION_STATE',
    running: true,
    audio: activeSession.audio,
    subtitle: activeSession.subtitle,
  });

  broadcastRuntime({
    type: 'SESSION_STATE',
    session: activeSession,
  });

  return activeSession;
}

async function stopSession() {
  const prevTabId = activeSession.tabId;
  activeSession.running = false;
  activeSession.tabId = null;
  activeSession.tabTitle = '';

  try {
    await chrome.runtime.sendMessage({ target: 'offscreen', type: 'OFFSCREEN_STOP' });
  } catch {
    // ignore
  }
  await closeOffscreenDocument();

  if (prevTabId) {
    await notifyContentTab(prevTabId, {
      type: 'SESSION_STATE',
      running: false,
      audio: activeSession.audio,
      subtitle: activeSession.subtitle,
    });
  }

  broadcastRuntime({
    type: 'SESSION_STATE',
    session: activeSession,
  });

  return activeSession;
}

chrome.tabs.onRemoved.addListener((tabId) => {
  if (activeSession.running && activeSession.tabId === tabId) {
    stopSession().catch(() => {});
  }
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.target === 'offscreen') return false;

  (async () => {
    switch (msg.type) {
      case 'GET_SESSION_STATE':
        sendResponse({ ok: true, session: activeSession });
        return;

      case 'START_SESSION': {
        let tabId = msg.tabId;
        if (!tabId) {
          const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
          tabId = tab?.id;
        }
        const session = await startSession(tabId, msg.audio, msg.subtitle);
        sendResponse({ ok: true, session });
        return;
      }

      case 'STOP_SESSION': {
        const session = await stopSession();
        sendResponse({ ok: true, session });
        return;
      }

      case 'UPDATE_AUDIO_CONFIG': {
        activeSession.audio = { ...activeSession.audio, ...msg.audio };
        if (activeSession.running) {
          chrome.runtime
            .sendMessage({
              target: 'offscreen',
              type: 'OFFSCREEN_UPDATE_AUDIO',
              audio: activeSession.audio,
            })
            .catch(() => {});
          notifyContentTab(activeSession.tabId, {
            type: 'AUDIO_CONFIG_SYNC',
            audio: activeSession.audio,
          });
        }
        broadcastRuntime({ type: 'AUDIO_CONFIG_SYNC', audio: activeSession.audio });
        sendResponse({ ok: true, audio: activeSession.audio });
        return;
      }

      case 'UPDATE_SUBTITLE_CONFIG': {
        activeSession.subtitle = { ...activeSession.subtitle, ...msg.subtitle };
        if (activeSession.tabId) {
          notifyContentTab(activeSession.tabId, {
            type: 'SUBTITLE_CONFIG_SYNC',
            subtitle: activeSession.subtitle,
          });
        }
        broadcastRuntime({ type: 'SUBTITLE_CONFIG_SYNC', subtitle: activeSession.subtitle });
        sendResponse({ ok: true, subtitle: activeSession.subtitle });
        return;
      }

      case 'CAPTURE_SPEAKER_SAMPLE': {
        if (!activeSession.running) {
          throw new Error('请先点击「开始同传」捕获当前视频声音，再采集说话人音色样本');
        }
        const res = await chrome.runtime.sendMessage({
          target: 'offscreen',
          type: 'OFFSCREEN_CAPTURE_SAMPLE',
          durationSec: msg.durationSec || 8,
          name: msg.name || '当前视频说话人',
        });
        sendResponse(res);
        return;
      }

      case 'OFFSCREEN_EVENT': {
        // Relay subtitles and status updates to both Side Panel and active video tab
        if (msg.event === 'subtitle' && activeSession.tabId) {
          notifyContentTab(activeSession.tabId, {
            type: 'SUBTITLE_UPDATE',
            payload: msg.payload,
          });
        }
        if (msg.event === 'stopped_unexpectedly') {
          await stopSession();
        }
        broadcastRuntime({
          type: 'LIVE_EVENT',
          event: msg.event,
          payload: msg.payload,
        });
        sendResponse({ ok: true });
        return;
      }

      default:
        sendResponse({ ok: false, error: 'Unknown message type' });
    }
  })().catch((err) => {
    sendResponse({ ok: false, error: err.message || String(err) });
  });

  return true;
});
