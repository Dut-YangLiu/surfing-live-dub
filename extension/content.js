(() => {
  if (window.__SURFING_LIVE_DUB_LOADED__) return;
  window.__SURFING_LIVE_DUB_LOADED__ = true;

  let host = null;
  let shadow = null;
  let userDraggedSubtitle = false;
  let state = {
    running: false,
    audio: { originalVolume: 0.2, dubVolume: 1.0 },
    subtitle: { enabled: true, bilingual: true, fontSize: 18, opacity: 0.84 },
    collapsed: false,
    lastSubtitle: null,
  };
  let hideSubTimer = null;

  function ensureOverlay() {
    if (host) {
      reparentToFullscreen();
      return;
    }

    host = document.createElement('div');
    host.id = 'surfing-live-dub-host';
    shadow = host.attachShadow({ mode: 'open' });

    shadow.innerHTML = `
      <style>
        :host {
          all: initial;
          font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Helvetica Neue", sans-serif;
        }
        .sub-box {
          position: fixed;
          left: 50%;
          bottom: 58px;
          transform: translateX(-50%);
          max-width: min(82vw, 860px);
          min-width: 240px;
          padding: 10px 18px;
          border-radius: 14px;
          background: rgba(12, 15, 24, var(--sub-opacity, 0.84));
          backdrop-filter: blur(12px);
          -webkit-backdrop-filter: blur(12px);
          border: 1px solid rgba(255, 255, 255, 0.14);
          box-shadow: 0 12px 32px rgba(0, 0, 0, 0.45);
          color: #f8fafc;
          text-align: center;
          pointer-events: auto;
          cursor: move;
          user-select: none;
          transition: opacity 0.2s ease;
          display: none;
        }
        .sub-box.visible {
          display: block;
        }
        .sub-translated {
          font-size: var(--sub-size, 18px);
          font-weight: 600;
          line-height: 1.45;
          letter-spacing: 0.2px;
          color: #ffffff;
          text-shadow: 0 1px 4px rgba(0, 0, 0, 0.6);
          display: -webkit-box;
          -webkit-line-clamp: 2;
          -webkit-box-orient: vertical;
          overflow: hidden;
        }
        .sub-source {
          margin-top: 4px;
          font-size: calc(var(--sub-size, 18px) * 0.76);
          line-height: 1.35;
          color: rgba(203, 213, 225, 0.88);
          display: -webkit-box;
          -webkit-line-clamp: 2;
          -webkit-box-orient: vertical;
          overflow: hidden;
        }
        .pill {
          position: fixed;
          right: 18px;
          bottom: 18px;
          display: none;
          align-items: center;
          gap: 10px;
          padding: 8px 12px;
          border-radius: 999px;
          background: rgba(15, 23, 42, 0.9);
          backdrop-filter: blur(12px);
          -webkit-backdrop-filter: blur(12px);
          border: 1px solid rgba(148, 163, 184, 0.26);
          box-shadow: 0 10px 28px rgba(0, 0, 0, 0.4);
          color: #e2e8f0;
          font-size: 12px;
          pointer-events: auto;
        }
        .pill.visible {
          display: flex;
        }
        .dot {
          width: 8px;
          height: 8px;
          border-radius: 50%;
          background: #22c55e;
          box-shadow: 0 0 8px #22c55e;
          flex-shrink: 0;
        }
        .ctl {
          display: flex;
          align-items: center;
          gap: 5px;
        }
        .ctl label {
          color: #94a3b8;
          white-space: nowrap;
        }
        .ctl input[type="range"] {
          width: 64px;
          accent-color: #38bdf8;
          cursor: pointer;
        }
        .val {
          min-width: 34px;
          text-align: right;
          font-variant-numeric: tabular-nums;
          color: #f1f5f9;
        }
        .btn {
          border: none;
          background: rgba(255, 255, 255, 0.1);
          color: #f8fafc;
          padding: 4px 8px;
          border-radius: 8px;
          cursor: pointer;
          font-size: 11px;
          transition: background 0.15s;
        }
        .btn:hover {
          background: rgba(255, 255, 255, 0.2);
        }
        .btn.danger {
          background: rgba(239, 68, 68, 0.25);
          color: #fecaca;
        }
        .btn.danger:hover {
          background: rgba(239, 68, 68, 0.45);
        }
        .pill.collapsed .expandable {
          display: none;
        }
      </style>

      <div class="sub-box" id="subBox">
        <div class="sub-translated" id="subTranslated"></div>
        <div class="sub-source" id="subSource"></div>
      </div>

      <div class="pill" id="pill">
        <span class="dot" title="同声传译运行中"></span>
        <span style="font-weight:600;color:#38bdf8">同传</span>
        <div class="ctl expandable">
          <label>原声</label>
          <input id="origRange" type="range" min="0" max="100" step="1" value="20" />
          <span class="val" id="origVal">20%</span>
        </div>
        <div class="ctl expandable">
          <label>译声</label>
          <input id="dubRange" type="range" min="0" max="200" step="5" value="100" />
          <span class="val" id="dubVal">100%</span>
        </div>
        <button class="btn expandable" id="muteOrigBtn" title="原声 0% 静音（不影响识别）">原声静音</button>
        <button class="btn expandable" id="toggleSubBtn">字幕</button>
        <button class="btn danger expandable" id="stopBtn">停止</button>
        <button class="btn" id="collapseBtn" title="折叠/展开">▾</button>
      </div>
    `;

    reparentToFullscreen();
    bindOverlayEvents();
    renderState();
  }

  function findPrimaryVideoRect() {
    const videos = Array.from(document.querySelectorAll('video'));
    let bestRect = null;
    let bestArea = 0;
    for (const v of videos) {
      const rect = v.getBoundingClientRect();
      const area = rect.width * rect.height;
      if (rect.width >= 200 && rect.height >= 120 && rect.bottom > 0 && rect.top < window.innerHeight && area > bestArea) {
        bestArea = area;
        bestRect = rect;
      }
    }
    return bestRect;
  }

  function alignSubtitleToVideo() {
    if (!shadow || userDraggedSubtitle) return;
    const subBox = shadow.getElementById('subBox');
    if (!subBox) return;
    const rect = findPrimaryVideoRect();
    if (!rect) {
      subBox.style.left = '50%';
      subBox.style.top = 'auto';
      subBox.style.bottom = '68px';
      subBox.style.transform = 'translateX(-50%)';
      subBox.style.maxWidth = 'min(82vw, 860px)';
      return;
    }
    const centerX = rect.left + rect.width / 2;
    const clearance = 68; // Clears 44px-56px player control bars (e.g. DeepLearning.AI .video-controls)
    const bottomFromViewport = Math.max(24, window.innerHeight - rect.bottom + clearance);
    subBox.style.left = `${Math.round(centerX)}px`;
    subBox.style.top = 'auto';
    subBox.style.bottom = `${Math.round(bottomFromViewport)}px`;
    subBox.style.transform = 'translateX(-50%)';
    subBox.style.maxWidth = `${Math.max(240, Math.round(rect.width * 0.88))}px`;
  }

  function reparentToFullscreen() {
    if (!host) return;
    const fsEl = document.fullscreenElement;
    const canHostChildren =
      fsEl && !['VIDEO', 'AUDIO', 'IFRAME', 'CANVAS'].includes(fsEl.tagName);
    const mountTarget = canHostChildren ? fsEl : document.documentElement;
    if (host.parentElement !== mountTarget) {
      mountTarget.appendChild(host);
    }
    alignSubtitleToVideo();
  }

  function bindOverlayEvents() {
    const subBox = shadow.getElementById('subBox');
    const origRange = shadow.getElementById('origRange');
    const dubRange = shadow.getElementById('dubRange');
    const muteOrigBtn = shadow.getElementById('muteOrigBtn');
    const toggleSubBtn = shadow.getElementById('toggleSubBtn');
    const stopBtn = shadow.getElementById('stopBtn');
    const collapseBtn = shadow.getElementById('collapseBtn');

    // Drag subtitle box freely
    let dragging = false;
    let startX = 0;
    let startY = 0;
    let boxLeft = 0;
    let boxTop = 0;

    subBox.addEventListener('mousedown', (e) => {
      dragging = true;
      userDraggedSubtitle = true;
      const rect = subBox.getBoundingClientRect();
      startX = e.clientX;
      startY = e.clientY;
      boxLeft = rect.left;
      boxTop = rect.top;
      subBox.style.transform = 'none';
      subBox.style.bottom = 'auto';
      subBox.style.left = `${boxLeft}px`;
      subBox.style.top = `${boxTop}px`;
    });

    subBox.addEventListener('dblclick', () => {
      userDraggedSubtitle = false;
      alignSubtitleToVideo();
    });

    window.addEventListener('mousemove', (e) => {
      if (!dragging) return;
      subBox.style.left = `${Math.max(8, boxLeft + (e.clientX - startX))}px`;
      subBox.style.top = `${Math.max(8, boxTop + (e.clientY - startY))}px`;
    });

    window.addEventListener('mouseup', () => {
      dragging = false;
    });

    origRange.addEventListener('input', () => {
      const vol = Number(origRange.value) / 100;
      state.audio.originalVolume = vol;
      shadow.getElementById('origVal').textContent = `${origRange.value}%`;
      chrome.runtime.sendMessage({
        type: 'UPDATE_AUDIO_CONFIG',
        audio: { originalVolume: vol },
      }).catch(() => {});
    });

    dubRange.addEventListener('input', () => {
      const vol = Number(dubRange.value) / 100;
      state.audio.dubVolume = vol;
      shadow.getElementById('dubVal').textContent = `${dubRange.value}%`;
      chrome.runtime.sendMessage({
        type: 'UPDATE_AUDIO_CONFIG',
        audio: { dubVolume: vol },
      }).catch(() => {});
    });

    muteOrigBtn.addEventListener('click', () => {
      const next = state.audio.originalVolume > 0 ? 0 : 0.2;
      state.audio.originalVolume = next;
      renderState();
      chrome.runtime.sendMessage({
        type: 'UPDATE_AUDIO_CONFIG',
        audio: { originalVolume: next },
      }).catch(() => {});
    });

    toggleSubBtn.addEventListener('click', () => {
      state.subtitle.enabled = !state.subtitle.enabled;
      renderState();
      chrome.runtime.sendMessage({
        type: 'UPDATE_SUBTITLE_CONFIG',
        subtitle: { enabled: state.subtitle.enabled },
      }).catch(() => {});
    });

    stopBtn.addEventListener('click', () => {
      chrome.runtime.sendMessage({ type: 'STOP_SESSION' }).catch(() => {});
    });

    collapseBtn.addEventListener('click', () => {
      state.collapsed = !state.collapsed;
      renderState();
    });
  }

  function clampCaptionTail(text, maxUnits = 96) {
    const clean = String(text || '').replace(/\s+/g, ' ').trim();
    if (!clean) return '';
    // Count visual width units (CJK = 2, ASCII = 1) from the tail
    let units = 0;
    let cutIdx = 0;
    for (let i = clean.length - 1; i >= 0; i--) {
      const code = clean.charCodeAt(i);
      units += code > 0x2e80 ? 2 : 1;
      if (units > maxUnits) {
        cutIdx = i + 1;
        break;
      }
    }
    if (cutIdx === 0) return clean;
    let tail = clean.slice(cutIdx).trim();
    // Prefer starting cleanly right after a sentence/clause boundary or space
    const punctMatch = tail.match(/^[^。！？!?，,；;.]{0,20}[。！？!?，,；;.]\s*/);
    if (punctMatch && tail.length - punctMatch[0].length >= 8) {
      tail = tail.slice(punctMatch[0].length).trim();
    } else if (/^[a-zA-Z0-9]/.test(tail) && cutIdx > 0 && /[a-zA-Z0-9]/.test(clean[cutIdx - 1])) {
      const sp = tail.indexOf(' ');
      if (sp > 0 && sp < 16) tail = tail.slice(sp + 1).trim();
    }
    return tail;
  }

  function renderState() {
    if (!shadow) return;
    const pill = shadow.getElementById('pill');
    const subBox = shadow.getElementById('subBox');
    const origRange = shadow.getElementById('origRange');
    const dubRange = shadow.getElementById('dubRange');
    const origVal = shadow.getElementById('origVal');
    const dubVal = shadow.getElementById('dubVal');
    const muteOrigBtn = shadow.getElementById('muteOrigBtn');
    const collapseBtn = shadow.getElementById('collapseBtn');

    pill.classList.toggle('visible', state.running);
    pill.classList.toggle('collapsed', state.collapsed);
    collapseBtn.textContent = state.collapsed ? '▸' : '▾';

    const origPct = Math.round((state.audio.originalVolume ?? 0.2) * 100);
    const dubPct = Math.round((state.audio.dubVolume ?? 1.0) * 100);
    origRange.value = String(origPct);
    dubRange.value = String(dubPct);
    origVal.textContent = `${origPct}%`;
    dubVal.textContent = `${dubPct}%`;
    muteOrigBtn.textContent = origPct === 0 ? '恢复原声' : '原声静音';

    subBox.style.setProperty('--sub-size', `${state.subtitle.fontSize || 18}px`);
    subBox.style.setProperty('--sub-opacity', String(state.subtitle.opacity ?? 0.84));

    if (!state.running || !state.subtitle.enabled || !state.lastSubtitle) {
      subBox.classList.remove('visible');
    } else {
      subBox.classList.add('visible');
      alignSubtitleToVideo();
      const transEl = shadow.getElementById('subTranslated');
      const srcEl = shadow.getElementById('subSource');
      transEl.textContent = clampCaptionTail(state.lastSubtitle.translatedText, 92) || '正在翻译…';
      if (state.subtitle.bilingual && state.lastSubtitle.sourceText) {
        srcEl.style.display = '-webkit-box';
        srcEl.textContent = clampCaptionTail(state.lastSubtitle.sourceText, 115);
      } else {
        srcEl.style.display = 'none';
      }
    }
  }

  document.addEventListener('fullscreenchange', () => {
    userDraggedSubtitle = false;
    reparentToFullscreen();
  });
  window.addEventListener('resize', alignSubtitleToVideo, { passive: true });
  window.addEventListener('scroll', alignSubtitleToVideo, { passive: true });

  chrome.runtime.onMessage.addListener((msg) => {
    if (!msg) return;
    if (msg.type === 'SESSION_STATE') {
      ensureOverlay();
      state.running = Boolean(msg.running);
      if (msg.audio) state.audio = { ...state.audio, ...msg.audio };
      if (msg.subtitle) state.subtitle = { ...state.subtitle, ...msg.subtitle };
      if (!state.running) state.lastSubtitle = null;
      renderState();
    } else if (msg.type === 'AUDIO_CONFIG_SYNC') {
      if (msg.audio) state.audio = { ...state.audio, ...msg.audio };
      renderState();
    } else if (msg.type === 'SUBTITLE_CONFIG_SYNC') {
      if (msg.subtitle) state.subtitle = { ...state.subtitle, ...msg.subtitle };
      renderState();
    } else if (msg.type === 'SUBTITLE_UPDATE' && msg.payload) {
      ensureOverlay();
      state.lastSubtitle = msg.payload;
      renderState();
      if (hideSubTimer) clearTimeout(hideSubTimer);
      hideSubTimer = setTimeout(() => {
        state.lastSubtitle = null;
        renderState();
      }, 9500);
    }
  });
})();
