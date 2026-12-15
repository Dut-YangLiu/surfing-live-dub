import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { WebSocket } from 'ws';
import { decodeWav } from '../server/wav.js';

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const BASE_URL = 'http://127.0.0.1:18765';
const WS_URL = 'ws://127.0.0.1:18765/ws';

function auditExtension() {
  console.log('\n=== [1/4] Auditing Chrome Extension Integrity ===');
  const extDir = path.join(ROOT, 'extension');
  const manifest = JSON.parse(fs.readFileSync(path.join(extDir, 'manifest.json'), 'utf8'));
  assert.equal(manifest.manifest_version, 3);

  const requiredFiles = [
    manifest.background.service_worker,
    manifest.side_panel.default_path,
    'offscreen.html',
    'offscreen.js',
    ...Object.values(manifest.icons),
    ...manifest.content_scripts.flatMap((cs) => [...(cs.js || []), ...(cs.css || [])]),
  ];
  for (const rel of requiredFiles) {
    assert.ok(fs.existsSync(path.join(extDir, rel)), `Missing extension file: ${rel}`);
  }

  // Verify every $('id') in sidepanel.js exists in sidepanel.html
  const spHtml = fs.readFileSync(path.join(extDir, 'sidepanel.html'), 'utf8');
  const spJs = fs.readFileSync(path.join(extDir, 'sidepanel.js'), 'utf8');
  const htmlIds = new Set([...spHtml.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
  const missingSpIds = [];
  for (const m of spJs.matchAll(/\$\('([^']+)'\)/g)) {
    if (!htmlIds.has(m[1])) missingSpIds.push(m[1]);
  }
  assert.deepEqual(missingSpIds, [], `Missing DOM IDs in sidepanel.html: ${missingSpIds.join(', ')}`);

  // Verify every shadow.getElementById('id') in content.js exists in shadow template
  const csJs = fs.readFileSync(path.join(extDir, 'content.js'), 'utf8');
  const shadowIds = new Set([...csJs.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
  const missingCsIds = [];
  for (const m of csJs.matchAll(/shadow\.getElementById\('([^']+)'\)/g)) {
    if (!shadowIds.has(m[1])) missingCsIds.push(m[1]);
  }
  assert.deepEqual(missingCsIds, [], `Missing Shadow DOM IDs in content.js: ${missingCsIds.join(', ')}`);

  console.log(`   OK: manifest v3 valid, ${requiredFiles.length} assets present, all sidepanel & content DOM IDs verified.`);
}

async function synthesizeEnglishPcm16Base64(sentence) {
  const tmpAiff = path.join(os.tmpdir(), `surfing-e2e-${Date.now()}-${Math.random().toString(36).slice(2)}.aiff`);
  const tmpWav = `${tmpAiff}.wav`;
  try {
    await execFileAsync('say', ['-v', 'Samantha', '-r', '175', '-o', tmpAiff, sentence]);
    await execFileAsync('afconvert', ['-f', 'WAVE', '-d', 'LEI16@16000', tmpAiff, tmpWav]);
    const wavBuf = await fsp.readFile(tmpWav);
    const { samples, sampleRate } = decodeWav(wavBuf);
    assert.equal(sampleRate, 16000);

    // Pack as exact Int16 LE base64 matching extension/offscreen.js
    const out = Buffer.alloc(samples.length * 2);
    for (let i = 0; i < samples.length; i++) {
      const s = Math.max(-1, Math.min(1, samples[i]));
      out.writeInt16LE(s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff), i * 2);
    }
    return {
      pcmInt16Base64: out.toString('base64'),
      durationSec: +(samples.length / 16000).toFixed(2),
    };
  } finally {
    await fsp.unlink(tmpAiff).catch(() => {});
    await fsp.unlink(tmpWav).catch(() => {});
  }
}

async function verifyMp3Audio(audioBase64, label) {
  const buf = Buffer.from(audioBase64, 'base64');
  assert.ok(buf.length > 2000, `${label}: audio too small (${buf.length} bytes)`);
  const tmpMp3 = path.join(os.tmpdir(), `surfing-out-${Date.now()}-${Math.random().toString(36).slice(2)}.mp3`);
  try {
    await fsp.writeFile(tmpMp3, buf);
    const { stdout } = await execFileAsync('afinfo', [tmpMp3]);
    const durMatch = stdout.match(/estimated duration:\s*([\d.]+)\s*sec/i);
    const durationSec = durMatch ? Number(durMatch[1]) : 0;
    assert.ok(durationSec > 0.5, `${label}: invalid audio duration from afinfo`);
    return { bytes: buf.length, durationSec: +durationSec.toFixed(2) };
  } finally {
    await fsp.unlink(tmpMp3).catch(() => {});
  }
}

function sendSegmentAndAwaitDub(ws, id, pcmInt16Base64, timeoutMs = 180000) {
  return new Promise((resolve, reject) => {
    let asrResult = null;
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Timeout waiting for dub_result #${id}`));
    }, timeoutMs);

    const onMsg = (raw) => {
      const msg = JSON.parse(raw.toString('utf8'));
      if (msg.type === 'asr_status') {
        if (msg.status.status === 'loading') {
          process.stdout.write(`\r   [Whisper] ${msg.status.message}          `);
        } else if (msg.status.status === 'ready') {
          console.log(`\n   [Whisper] ${msg.status.message}`);
        }
      } else if (msg.type === 'asr_result' && msg.id === id) {
        asrResult = msg;
      } else if (msg.type === 'dub_result' && msg.id === id) {
        cleanup();
        resolve({ asrResult, dubResult: msg });
      } else if (msg.type === 'pipeline_error' && msg.id === id) {
        cleanup();
        reject(new Error(`Pipeline error on #${id}: ${msg.message}`));
      } else if (msg.type === 'segment_empty' && msg.id === id) {
        cleanup();
        reject(new Error(`ASR returned empty text for #${id}`));
      }
    };

    const cleanup = () => {
      clearTimeout(timer);
      ws.off('message', onMsg);
    };

    ws.on('message', onMsg);
    ws.send(
      JSON.stringify({
        type: 'audio_segment',
        id,
        sampleRate: 16000,
        pcmInt16Base64,
      })
    );
  });
}

async function run() {
  auditExtension();

  const origConfig = await (await fetch(`${BASE_URL}/api/config`)).json();

  // Ensure clean default EN -> ZH config
  await fetch(`${BASE_URL}/api/config`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sourceLang: 'en',
      targetLang: 'zh-CN',
      asr: { provider: 'local-whisper', localModel: 'Xenova/whisper-base' },
      translator: { provider: 'free-google' },
      tts: { provider: 'edge-tts', voice: 'zh-CN-XiaoxiaoNeural', rate: '+10%' },
    }),
  });

  const ws = new WebSocket(WS_URL);
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });

  try {
    console.log('\n=== [2/4] End-to-End Real Audio Test #1: EN -> ZH (Local Whisper + Free Translate + Edge-TTS) ===');
    const s1 = 'Welcome to our real time simultaneous translation demo. You can control original and translated volumes independently.';
    const audio1 = await synthesizeEnglishPcm16Base64(s1);
    console.log(`   Generated input English speech (${audio1.durationSec}s, 16kHz PCM)`);
    console.log('   Running through WebSocket pipeline (first run downloads/loads Xenova/whisper-base)...');

    const r1 = await sendSegmentAndAwaitDub(ws, 101, audio1.pcmInt16Base64, 240000);
    const mp3Info1 = await verifyMp3Audio(r1.dubResult.audioBase64, 'EN->ZH');
    console.log(`   Source ASR : "${r1.dubResult.sourceText}"`);
    console.log(`   Translated : "${r1.dubResult.translatedText}"`);
    console.log(`   Output MP3 : ${mp3Info1.bytes} bytes, ${mp3Info1.durationSec}s playable audio`);
    console.log(`   Latency #1 : total=${r1.dubResult.latencyMs}ms (ASR=${r1.dubResult.breakdown.asrMs}ms [incl. cold model load], MT=${r1.dubResult.breakdown.translateMs}ms, TTS=${r1.dubResult.breakdown.ttsMs}ms)`);
    assert.ok(/[\u4e00-\u9fff]/.test(r1.dubResult.translatedText), 'Expected Chinese translation');

    console.log('\n=== [3/4] Warm Inference Test #2: Hot-switch Output Language -> Japanese (EN -> JA) ===');
    await fetch(`${BASE_URL}/api/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        targetLang: 'ja-JP',
        tts: { provider: 'edge-tts', voice: 'ja-JP-NanamiNeural' },
      }),
    });
    const s2 = 'Artificial intelligence makes watching foreign videos much easier.';
    const audio2 = await synthesizeEnglishPcm16Base64(s2);
    console.log(`   Generated input English speech (${audio2.durationSec}s, 16kHz PCM)`);

    const r2 = await sendSegmentAndAwaitDub(ws, 102, audio2.pcmInt16Base64, 60000);
    const mp3Info2 = await verifyMp3Audio(r2.dubResult.audioBase64, 'EN->JA');
    console.log(`   Source ASR : "${r2.dubResult.sourceText}"`);
    console.log(`   Translated : "${r2.dubResult.translatedText}"`);
    console.log(`   Output MP3 : ${mp3Info2.bytes} bytes, ${mp3Info2.durationSec}s playable audio`);
    console.log(`   Latency #2 : total=${r2.dubResult.latencyMs}ms (ASR=${r2.dubResult.breakdown.asrMs}ms [warm!], MT=${r2.dubResult.breakdown.translateMs}ms, TTS=${r2.dubResult.breakdown.ttsMs}ms)`);
    assert.ok(/[\u3040-\u30ff\u4e00-\u9fff]/.test(r2.dubResult.translatedText), 'Expected Japanese translation');

    console.log('\n=== [4/4] Restoring Default Config (auto -> zh-CN) ===');
    await fetch(`${BASE_URL}/api/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sourceLang: origConfig.sourceLang || 'auto',
        targetLang: 'zh-CN',
        tts: { provider: 'edge-tts', voice: 'zh-CN-XiaoxiaoNeural' },
      }),
    });

    console.log('\n✅ FULL END-TO-END FLOW VERIFIED SUCCESSFULLY!');
  } finally {
    ws.close();
  }
}

run().catch((err) => {
  console.error('\n❌ E2E Verification Failed:', err);
  process.exit(1);
});
