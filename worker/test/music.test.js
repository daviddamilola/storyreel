import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { loadConfig } from '../src/config.js';
import * as media from '../src/media/index.js';
import { planMoods, impactOffset, FINALE_SEC } from '../src/media/music.js';
import { voicestudioRequest } from '../src/media/narration.js';
import { normaliseScript } from '../src/media/script.js';

const FF = process.env.FFMPEG_PATH || 'ffmpeg';
const FP = process.env.FFPROBE_PATH || 'ffprobe';
const tmp = () => mkdtempSync(join(tmpdir(), 'storyreel-music-'));
const cfgOf = (over = {}) => loadConfig({ workDir: tmp(), scriptProvider: 'mock', imageProvider: 'mock', ttsProvider: 'mock', clipProvider: 'none', musicProvider: 'none', ...over });
const ff = (args) => execFileSync(FF, ['-hide_banner', '-loglevel', 'error', '-y', ...args]);
const duration = (p) => Number(execFileSync(FP, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', p], { encoding: 'utf8' }));
function meanVolume(p, from, len) {
  const r = spawnSync(FF, ['-hide_banner', '-ss', String(from), '-t', String(len), '-i', p, '-vn', '-af', 'volumedetect', '-f', 'null', '-'], { encoding: 'utf8' });
  return Number((r.stderr.match(/mean_volume:\s*(-?[\d.]+) dB/) || [])[1]);
}

async function storyboard(cfg, dir, { clipFor } = {}) {
  const script = await media.generateScript({ topic: 'a brave little boat', age: '3-7', style: 'picture-book', length: 'short', notes: '' }, cfg);
  const scenes = [];
  for (const sc of script.scenes) {
    const img = await media.generateImage({ scene: sc, script, outPath: join(dir, `s${sc.n}.jpg`), refPaths: [], jobDir: dir }, cfg);
    const nar = await media.generateNarration({ text: sc.narration, outPath: join(dir, `s${sc.n}.wav`) }, cfg);
    scenes.push({ n: sc.n, narration: sc.narration, imagePath: img.path, audioPath: nar.path, durationSec: nar.durationSec, clipPath: clipFor === sc.n ? join(dir, 'clip.mp4') : null });
  }
  return { script, scenes };
}

test('planMoods gives every scene a mood, keeps the script\'s own, and always ends on the climax', () => {
  const ten = planMoods(Array.from({ length: 10 }, () => ({})));
  assert.equal(ten.length, 10);
  assert.equal(ten[0], 'ominous');
  assert.equal(ten[9], 'climax');
  assert.ok(ten.indexOf('quiet') < ten.indexOf('march'));
  assert.equal(ten.filter((m) => m === 'climax').length, 1);
  const kept = planMoods([{ mood: 'hopeful' }, { mood: 'Quiet' }, { mood: 'nonsense' }, { mood: 'rally' }, { mood: 'hopeful' }]);
  assert.equal(kept[0], 'hopeful'); assert.equal(kept[1], 'quiet'); assert.equal(kept[4], 'climax');
  assert.deepEqual(planMoods([{}, {}]), ['ominous', 'climax']);
});

test('impactOffset follows the climax phrase and stays inside the narration', () => {
  const text = 'He swung it and released. The stone struck the giant, and he fell.';
  const at = impactOffset(text, 10, 'stone struck');
  assert.ok(at > 3 && at < 6, String(at));
  assert.ok(Math.abs(impactOffset(text, 10, 'not in the text') - 6.85) < 0.01);
  assert.ok(impactOffset('short', 3, '') <= 2.5);
});

test('normaliseScript keeps valid moods and the climax phrase, and drops unknown moods', () => {
  const s = normaliseScript({ title: 'T', climaxPhrase: 'stone struck', scenes: [
    { narration: 'one', imagePrompt: 'a', mood: 'Ominous' }, { narration: 'two', imagePrompt: 'b', mood: 'jazzy' }, { narration: 'three', imagePrompt: 'c', mood: 'climax' }] }, { length: 'short' });
  assert.equal(s.scenes[0].mood, 'ominous');
  assert.equal(s.scenes[1].mood, undefined);
  assert.equal(s.climaxPhrase, 'stone struck');
});

test('voicestudio narration: request shape, missing voice, and a round trip against a local server', async () => {
  assert.throws(() => voicestudioRequest('hi', { voicestudioVoice: '' }), /STORYREEL_VOICESTUDIO_VOICE/);
  const dir = tmp();
  const sample = join(dir, 'reply.wav');
  ff(['-f', 'lavfi', '-i', 'sine=frequency=220:duration=2.5', '-ar', '24000', '-ac', '1', sample]);
  let seen = null;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      seen = { url: req.url, method: req.method, body: JSON.parse(body) };
      if (seen.body.voice === 'missing') { res.writeHead(404, { 'content-type': 'application/json' }); res.end('{"error":{"message":"voice not found"}}'); return; }
      res.writeHead(200, { 'content-type': 'audio/wav' }); res.end(readFileSync(sample));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}/`;
  try {
    const cfg = cfgOf({ ttsProvider: 'voicestudio', voicestudioUrl: url, voicestudioVoice: 'Dave', voicestudioSpeed: 0.9 });
    const out = join(dir, 'n.wav');
    const r = await media.generateNarration({ text: 'Two great armies stood.', outPath: out }, cfg);
    assert.equal(seen.url, '/v1/audio/speech');
    assert.deepEqual(seen.body, { model: 'tts-1', voice: 'Dave', input: 'Two great armies stood.', response_format: 'wav', speed: 0.9 });
    assert.ok(existsSync(out));
    assert.ok(Math.abs(r.durationSec - 2.5) < 0.2, String(r.durationSec));
    await assert.rejects(media.generateNarration({ text: 'x', outPath: join(dir, 'm.wav') }, { ...cfg, voicestudioVoice: 'missing' }), /HTTP 404.*voice not found/);
  } finally { server.close(); }
  await assert.rejects(media.generateNarration({ text: 'x', outPath: join(dir, 'z.wav') }, cfgOf({ ttsProvider: 'voicestudio', voicestudioUrl: 'http://127.0.0.1:9', voicestudioVoice: 'Dave' })), /not reachable/);
});

test('file music is mixed under the whole video without changing its length', async () => {
  const dir = tmp();
  const track = join(dir, 'track.wav');
  ff(['-f', 'lavfi', '-i', 'sine=frequency=330:duration=4', '-ac', '2', track]);
  const plain = cfgOf();
  const { script, scenes } = await storyboard(plain, dir);
  const a = await media.assemble({ script, scenes, outPath: join(dir, 'plain.mp4') }, plain);
  const b = await media.assemble({ script, scenes, outPath: join(dir, 'music.mp4') }, { ...plain, musicProvider: 'file', musicFile: track });
  assert.ok(Math.abs(a.durationSec - b.durationSec) < 0.2);
  assert.ok(meanVolume(join(dir, 'plain.mp4'), 4, 5) < -80, 'mock narration alone is silent');
  assert.ok(meanVolume(join(dir, 'music.mp4'), 4, 5) > -50, 'the track is audible, looped past its own 4 seconds');
  await assert.rejects(media.assemble({ script, scenes, outPath: join(dir, 'x.mp4') }, { ...plain, musicProvider: 'file', musicFile: join(dir, 'nope.wav') }), /STORYREEL_MUSIC_FILE/);
});

test('a short clip plays once and holds; it is never looped', async () => {
  const dir = tmp();
  const cfg = cfgOf();
  // 2 seconds: black for the first second, white for the second. A loop would return to black.
  ff(['-f', 'lavfi', '-i', 'color=c=black:s=640x360:r=30:d=1', '-f', 'lavfi', '-i', 'color=c=white:s=640x360:r=30:d=1', '-filter_complex', '[0:v][1:v]concat=n=2:v=1[v]', '-map', '[v]', '-pix_fmt', 'yuv420p', join(dir, 'clip.mp4')]);
  const { script, scenes } = await storyboard(cfg, dir, { clipFor: 1 });
  const out = join(dir, 'held.mp4');
  await media.assemble({ script, scenes, outPath: out }, cfg);
  const sceneLen = scenes[0].durationSec + 0.6;
  const frame = join(dir, 'late.png');
  ff(['-ss', String(3 + sceneLen - 0.3), '-i', out, '-frames:v', '1', '-vf', 'crop=200:200:100:100,scale=1:1', '-pix_fmt', 'gray', '-f', 'rawvideo', frame]);
  assert.ok(readFileSync(frame)[0] > 200, 'the end of the scene still shows the clip\'s last (white) frame');
});

const pyOk = spawnSync(process.env.STORYREEL_PYTHON || 'python3', ['-c', 'import numpy, tinysoundfont, pretty_midi'], { encoding: 'utf8' }).status === 0;
test('the score covers the video, adds a finale, and ends louder than it began', { skip: pyOk ? false : 'python with numpy, tinysoundfont and pretty_midi is not installed' }, async () => {
  const dir = tmp();
  const plain = cfgOf();
  const { script, scenes } = await storyboard(plain, dir);
  const a = await media.assemble({ script, scenes, outPath: join(dir, 'plain.mp4') }, plain);
  const b = await media.assemble({ script, scenes, outPath: join(dir, 'scored.mp4') }, { ...plain, musicProvider: 'score' });
  assert.ok(Math.abs(b.durationSec - (a.durationSec + FINALE_SEC)) < 0.3, `${a.durationSec} -> ${b.durationSec}`);
  const start = meanVolume(join(dir, 'scored.mp4'), 4, 6);
  const end = meanVolume(join(dir, 'scored.mp4'), b.durationSec - 4.5, 3);
  assert.ok(start > -60, `opening is audible (${start} dB)`);
  assert.ok(end > start + 6, `finale (${end} dB) is clearly louder than the opening (${start} dB)`);
});

const kokoroDir = process.env.STORYREEL_KOKORO_MODEL_DIR || '';
const kokoroOk = kokoroDir && existsSync(join(kokoroDir, 'kokoro-v1.0.onnx'))
  && spawnSync(process.env.STORYREEL_PYTHON || 'python3', ['-c', 'import kokoro_onnx, soundfile'], { encoding: 'utf8' }).status === 0;
test('kokoro narration speaks the text and rejects an unknown voice', { skip: kokoroOk ? false : 'kokoro-onnx or its model files are not available (set STORYREEL_KOKORO_MODEL_DIR)' }, async () => {
  const dir = tmp();
  const cfg = cfgOf({ ttsProvider: 'kokoro', kokoroModelDir: kokoroDir });
  const r = await media.generateNarration({ text: 'Two great armies stood on opposite hills.', outPath: join(dir, 'k.wav') }, cfg);
  assert.ok(r.durationSec > 1.5 && r.durationSec < 8, String(r.durationSec));
  assert.ok(meanVolume(join(dir, 'k.wav'), 0, 5) > -40, 'there is speech, not silence');
  await assert.rejects(media.generateNarration({ text: 'x', outPath: join(dir, 'u.wav') }, { ...cfg, kokoroVoice: 'nobody' }), /Unknown Kokoro voice/);
});
