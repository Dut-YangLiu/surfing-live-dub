import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { WebSocket } from 'ws';
import { decodeWav, encodeWav, resampleLinear } from '../server/wav.js';
import { translateText } from '../server/translate/index.js';
import { loadConfig } from '../server/config.js';

const execFileAsync = promisify(execFile);
const BASE_URL = 'http://127.0.0.1:18765';

async function run() {
  console.log('1) Checking /api/health...');
  const health = await (await fetch(`${BASE_URL}/api/health`)).json();
  assert.equal(health.ok, true);
  console.log('   OK:', health.version);

  console.log('2) Checking /api/languages & /api/voices...');
  const langs = await (await fetch(`${BASE_URL}/api/languages`)).json();
  assert.ok(langs.targetLanguages.length >= 10);
  const zhVoices = await (await fetch(`${BASE_URL}/api/voices?lang=zh-CN`)).json();
  assert.ok(zhVoices.voices.length > 0);
  console.log(`   OK: ${langs.targetLanguages.length} languages, ${zhVoices.voices.length} zh-CN voices`);

  console.log('3) Testing free translation + hotwords...');
  const cfg = loadConfig();
  const translated = await translateText('Hello everyone, Kubernetes is awesome for cloud native apps.', {
    ...cfg,
    sourceLang: 'en',
    targetLang: 'zh-CN',
    translator: { ...cfg.translator, provider: 'free-google', hotwords: 'Kubernetes=K8s' },
  });
  assert.ok(translated.includes('K8s'), `Expected K8s in "${translated}"`);
  console.log('   OK:', translated);

  console.log('4) Testing Edge-TTS live preview synthesis (zh-CN & ja-JP)...');
  const prevZh = await (
    await fetch(`${BASE_URL}/api/tts/preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetLang: 'zh-CN', tts: { provider: 'edge-tts', voice: 'zh-CN-XiaoxiaoNeural' } }),
    })
  ).json();
  assert.ok(prevZh.audioBase64 && prevZh.audioBase64.length > 1000);
  const prevJa = await (
    await fetch(`${BASE_URL}/api/tts/preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetLang: 'ja-JP', tts: { provider: 'edge-tts', voice: 'ja-JP-NanamiNeural' } }),
    })
  ).json();
  assert.ok(prevJa.audioBase64 && prevJa.audioBase64.length > 1000);
  console.log(`   OK: zh-CN (${prevZh.audioBase64.length} b64), ja-JP (${prevJa.audioBase64.length} b64)`);

  console.log('5) Testing WAV codec & Cloned Voice CRUD...');
  const tmpAiff = path.join(os.tmpdir(), `surfing-test-${Date.now()}.aiff`);
  const tmpWav = path.join(os.tmpdir(), `surfing-test-${Date.now()}.wav`);
  try {
    await execFileAsync('say', ['-v', 'Samantha', '-o', tmpAiff, 'Hello, this is a voice sample test.']);
    await execFileAsync('afconvert', ['-f', 'WAVE', '-d', 'LEI16@16000', tmpAiff, tmpWav]);
    const rawWav = await fs.readFile(tmpWav);
    const decoded = decodeWav(rawWav);
    assert.equal(decoded.sampleRate, 16000);
    assert.ok(decoded.samples.length > 8000);
    const reencoded = encodeWav(resampleLinear(decoded.samples, 16000, 16000), 16000);
    assert.ok(reencoded.length > 16000);

    const saved = await (
      await fetch(`${BASE_URL}/api/cloned-voices`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'SmokeTestVoice',
          audioBase64: reencoded.toString('base64'),
          ext: 'wav',
          refText: 'Hello, this is a voice sample test.',
          source: 'smoke-test',
        }),
      })
    ).json();
    assert.ok(saved.voice?.id);

    const audioRes = await fetch(`${BASE_URL}/api/cloned-voices/${saved.voice.id}/audio`);
    assert.equal(audioRes.status, 200);
    const audioBytes = (await audioRes.arrayBuffer()).byteLength;
    assert.equal(audioBytes, reencoded.length);

    const delRes = await fetch(`${BASE_URL}/api/cloned-voices/${saved.voice.id}`, { method: 'DELETE' });
    assert.equal(delRes.status, 200);
    console.log(`   OK: WAV round-trip & Cloned Voice CRUD verified (${audioBytes} bytes)`);
  } finally {
    await fs.unlink(tmpAiff).catch(() => {});
    await fs.unlink(tmpWav).catch(() => {});
  }

  console.log('6) Testing WebSocket /ws handshake & ping...');
  await new Promise((resolve, reject) => {
    const ws = new WebSocket('ws://127.0.0.1:18765/ws');
    let gotHello = false;
    const timer = setTimeout(() => {
      ws.close();
      reject(new Error('WS timeout'));
    }, 5000);
    ws.on('message', (data) => {
      const msg = JSON.parse(data.toString());
      if (msg.type === 'hello') {
        gotHello = true;
        ws.send(JSON.stringify({ type: 'ping' }));
      } else if (msg.type === 'pong' && gotHello) {
        clearTimeout(timer);
        ws.close();
        resolve();
      }
    });
    ws.on('error', reject);
  });
  console.log('   OK: WebSocket hello + ping/pong verified');

  console.log('\n✅ ALL SMOKE TESTS PASSED!');
}

run().catch((err) => {
  console.error('❌ Smoke test failed:', err);
  process.exit(1);
});
