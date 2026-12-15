import { execFile } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { WebSocket } from 'ws';
import { decodeWav } from '../server/wav.js';

const execFileAsync = promisify(execFile);
const BASE_URL = 'http://127.0.0.1:18765';
const WS_URL = 'ws://127.0.0.1:18765/ws';

async function generateEnglishPcm16(sentence) {
  const tmpAiff = path.join(os.tmpdir(), `surfing-gl-${Date.now()}.aiff`);
  const tmpWav = `${tmpAiff}.wav`;
  try {
    await execFileAsync('say', ['-v', 'Samantha', '-r', '170', '-o', tmpAiff, sentence]);
    await execFileAsync('afconvert', ['-f', 'WAVE', '-d', 'LEI16@16000', tmpAiff, tmpWav]);
    const wavBuf = await fsp.readFile(tmpWav);
    const { samples } = decodeWav(wavBuf);
    // Append 1.5s trailing silence so model finishes utterance cleanly
    const padded = new Float32Array(samples.length + 24000);
    padded.set(samples);
    return { samples: padded, speechSec: +(samples.length / 16000).toFixed(2) };
  } finally {
    await fsp.unlink(tmpAiff).catch(() => {});
    await fsp.unlink(tmpWav).catch(() => {});
  }
}

function float32SliceToInt16Base64(slice) {
  const buf = Buffer.alloc(slice.length * 2);
  for (let i = 0; i < slice.length; i++) {
    const s = Math.max(-1, Math.min(1, slice[i]));
    buf.writeInt16LE(s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff), i * 2);
  }
  return buf.toString('base64');
}

async function run() {
  console.log('1) Testing /api/gemini-live/test handshake...');
  const testRes = await fetch(`${BASE_URL}/api/gemini-live/test`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  const testJson = await testRes.json();
  console.log('   Handshake result:', testRes.status, testJson);
  if (!testRes.ok) {
    process.exit(1);
  }

  console.log('\n2) Generating real English speech (16kHz PCM)...');
  const sentence = 'An agent harness wraps a large language model with tools and memory so it can complete complex tasks reliably.';
  const { samples, speechSec } = await generateEnglishPcm16(sentence);
  console.log(`   Generated ${speechSec}s English audio (+ 1.5s trailing silence)`);

  console.log('\n3) Streaming real-time ~128ms PCM chunks over /ws to gemini-4-live-translate...');
  const ws = new WebSocket(WS_URL);
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });

  let pcmChunks = 0;
  let totalOutBytes = 0;
  let outSampleRate = 24000;
  let firstChunkLatency = null;
  const subtitles = new Map();
  const errors = [];
  let startStreamTime = Date.now();
  let lastRxTime = Date.now();

  ws.on('message', (raw) => {
    const msg = JSON.parse(raw.toString('utf8'));
    if (msg.type === 'gemini_status') {
      console.log(`   [status] ${msg.status}: ${msg.message}`);
    } else if (msg.type === 'live_pcm_chunk') {
      lastRxTime = Date.now();
      pcmChunks += 1;
      outSampleRate = msg.sampleRate || 24000;
      const bytes = Buffer.from(msg.pcmInt16Base64, 'base64').length;
      totalOutBytes += bytes;
      if (firstChunkLatency === null) {
        firstChunkLatency = Date.now() - startStreamTime;
        console.log(`   [audio] First translated PCM chunk arrived at +${firstChunkLatency}ms (sampleRate=${outSampleRate}Hz, ${bytes} bytes)`);
      }
    } else if (msg.type === 'live_subtitle') {
      lastRxTime = Date.now();
      subtitles.set(msg.id, msg);
    } else if (msg.type === 'pipeline_error') {
      errors.push(msg.message);
      console.error('   [error]', msg.message);
    }
  });

  // Stream 2048-sample chunks (128ms each) at real-time pace
  startStreamTime = Date.now();
  const CHUNK = 2048;
  for (let i = 0; i < samples.length; i += CHUNK) {
    const slice = samples.subarray(i, Math.min(i + CHUNK, samples.length));
    ws.send(
      JSON.stringify({
        type: 'pcm_stream',
        sampleRate: 16000,
        pcmInt16Base64: float32SliceToInt16Base64(slice),
      })
    );
    await new Promise((r) => setTimeout(r, 128));
  }

  // Wait up to 6s after stream ends for final chunks/subtitles
  const waitStart = Date.now();
  while (Date.now() - waitStart < 6000 && Date.now() - lastRxTime < 2200) {
    await new Promise((r) => setTimeout(r, 250));
  }
  if (pcmChunks === 0) {
    await new Promise((r) => setTimeout(r, 3000));
  }

  ws.close();

  const outSec = +(totalOutBytes / 2 / outSampleRate).toFixed(2);
  console.log('\n=== Gemini 4 Live Translate Real-Stream Summary ===');
  console.log(`   Translated audio chunks : ${pcmChunks} (${totalOutBytes} bytes = ${outSec}s @ ${outSampleRate}Hz)`);
  console.log(`   First audio arrival     : ${firstChunkLatency !== null ? `${firstChunkLatency}ms from stream start` : 'NONE'}`);
  console.log(`   Subtitles received      : ${subtitles.size}`);
  for (const [id, sub] of subtitles) {
    console.log(`     [#${id}] SRC: "${sub.sourceText}"`);
    console.log(`     [#${id}] DST: "${sub.translatedText}"`);
  }
  if (errors.length) {
    console.log('   Errors:', errors);
    process.exit(1);
  }
  if (pcmChunks === 0) {
    console.error('❌ No translated audio received!');
    process.exit(1);
  }
  console.log('\n✅ GEMINI 4 LIVE TRANSLATE STREAM VERIFIED!');
}

run().catch((err) => {
  console.error('❌ Test failed:', err);
  process.exit(1);
});
