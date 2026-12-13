import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir, readFile, copyFile, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.js';
import { generateScript, generateImage, generateNarration, generateClip, assemble } from '../src/media/index.js';
import { normaliseScript } from '../src/media/script.js';
import { buildTtsCommand } from '../src/media/narration.js';
import { layoutCaption } from '../src/media/assemble.js';
import { probe, ffmpeg } from '../src/media/ffmpeg.js';

let workDir;
const mock = (over = {}) => loadConfig({
  workDir, scriptProvider: 'mock', imageProvider: 'mock', ttsProvider: 'mock', clipProvider: 'none',
  ffmpeg: process.env.FFMPEG_PATH || 'ffmpeg', ffprobe: process.env.FFPROBE_PATH || 'ffprobe', fontFile: '', ...over,
});
const job = { topic: 'the tortoise and the hare', age: '3-7', style: 'picture-book', length: 'short', notes: '' };

before(async () => { workDir = await mkdtemp(join(tmpdir(), 'storyreel-media-')); });
after(async () => { if (!process.env.STORYREEL_KEEP_TEST_OUTPUT) await rm(workDir, { recursive: true, force: true }); });

test('mock script: scene counts and motion flags', async () => {
  const short = await generateScript(job, mock());
  assert.equal(short.scenes.length, 6);
  assert.deepEqual(short.scenes.map((s) => s.n), [1, 2, 3, 4, 5, 6]);
  assert.ok(short.title && short.styleGuide && short.characters.length >= 1);
  assert.ok(short.scenes.every((s) => s.motion === false && s.narration && /no text/i.test(s.imagePrompt)));
  const medium = await generateScript({ ...job, length: 'medium' }, mock());
  assert.equal(medium.scenes.length, 10);
  const anim = await generateScript({ ...job, style: 'animated', length: 'medium' }, mock());
  const moving = anim.scenes.filter((s) => s.motion).length;
  assert.ok(moving >= 3 && moving <= 4, `about a third in motion, got ${moving}`);
  const animShort = await generateScript({ ...job, style: 'animated' }, mock());
  assert.equal(animShort.scenes.filter((s) => s.motion).length, 2);
  assert.deepEqual(await generateScript(job, mock()), short, 'deterministic');
});

test('gemini script normalisation: good and bad payloads', () => {
  const good = '```json\n' + JSON.stringify({
    title: '  David and Goliath ',
    styleGuide: 'soft watercolour',
    characters: [{ name: 'David', description: 'a shepherd boy' }, { nope: 1 }],
    scenes: Array.from({ length: 11 }, (_, i) => ({ n: 40 + i, narration: ` Scene   text ${i}. `, imagePrompt: i ? 'A hill, no text in the image' : 'A hill', motion: i === 1 ? 'true' : i === 2 })),
  }) + '\n```';
  const s = normaliseScript(good, { style: 'animated', length: 'short' });
  assert.equal(s.title, 'David and Goliath');
  assert.equal(s.scenes.length, 8, 'clamped to the short maximum');
  assert.deepEqual(s.scenes.map((x) => x.n), [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.deepEqual(s.scenes.map((x) => x.motion), [false, true, true, false, false, false, false, false]);
  assert.equal(s.scenes[0].narration, 'Scene text 0.');
  assert.match(s.scenes[0].imagePrompt, /no text in the image/i);
  assert.equal(s.characters.length, 1);
  const pb = normaliseScript(good, { style: 'picture-book', length: 'medium' });
  assert.equal(pb.scenes.length, 11);
  assert.ok(pb.scenes.every((x) => x.motion === false));

  assert.throws(() => normaliseScript('not json at all'), /not valid JSON/);
  assert.throws(() => normaliseScript({ title: 'x' }), /scenes/);
  assert.throws(() => normaliseScript({ title: 'x', scenes: [{ narration: 'only one' }] }), /usable scenes/);
  assert.throws(() => normaliseScript({ scenes: [1, 2, 3, 4].map((i) => ({ narration: `s${i}` })) }), /title/);
});

test('helpers: tts command quoting and caption wrapping', () => {
  const cmd = buildTtsCommand('tts --in {text_file} --out {out}', "/tmp/a b/it's.txt", '/tmp/o.wav');
  assert.equal(cmd, `tts --in '/tmp/a b/it'\\''s.txt' --out '/tmp/o.wav'`);
  const long = Array.from({ length: 25 }, () => 'wonderful').join(' ');
  const { lines, size } = layoutCaption(long);
  assert.ok(lines.length <= 5 && size >= 36);
  assert.equal(lines.join(' '), long, 'no words lost');
  assert.ok(layoutCaption('A short line.').lines.length === 1);
});

test('gemini providers fail clearly without a key', async () => {
  await assert.rejects(generateScript(job, mock({ scriptProvider: 'gemini', geminiApiKey: '' })), /GEMINI_API_KEY/);
  await assert.rejects(generateImage({ scene: { n: 1, imagePrompt: 'x' }, script: {}, outPath: join(workDir, 'x.jpg') }, mock({ imageProvider: 'gemini', geminiApiKey: '' })), /GEMINI_API_KEY/);
  await assert.rejects(generateNarration({ text: 'hi', outPath: join(workDir, 'x.wav') }, mock({ ttsProvider: 'command', ttsCommand: '' })), /STORYREEL_TTS_COMMAND/);
});

test('end to end with mock providers', { timeout: 300_000 }, async () => {
  const cfg = mock();
  const jobDir = join(workDir, 'job-1');
  await mkdir(jobDir, { recursive: true });
  const script = await generateScript(job, cfg);
  // make one caption long enough to need three lines
  script.scenes[2].narration = 'Pip asked a wise old owl named Olu to tell the whole story, from the very first sunny morning to the very last sleepy night, without missing anything.';
  const scenes = [];
  for (const scene of script.scenes) {
    const nn = String(scene.n).padStart(2, '0');
    const img = await generateImage({ scene, script, outPath: join(jobDir, `scene-${nn}.jpg`), refPaths: [], jobDir }, cfg);
    assert.equal(img.status, 'done');
    const nar = await generateNarration({ text: scene.narration, outPath: join(jobDir, `scene-${nn}.wav`) }, cfg);
    assert.ok(nar.durationSec >= 2);
    const clip = await generateClip({ scene, script, imagePath: img.path, outPath: join(jobDir, `scene-${nn}.mp4`), jobDir }, cfg);
    assert.deepEqual(clip, { status: 'skipped' });
    scenes.push({ n: scene.n, narration: scene.narration, imagePath: img.path, audioPath: nar.path, durationSec: nar.durationSec, clipPath: null });
  }
  const imgInfo = await probe(scenes[0].imagePath, cfg);
  assert.equal(imgInfo.streams[0].width, 1920);
  assert.equal(imgInfo.streams[0].height, 1080);
  const wav = (await probe(scenes[0].audioPath, cfg)).streams[0];
  assert.equal(wav.sample_rate, '48000');
  assert.equal(wav.channels, 1);

  // scene 2 uses a short real clip (shorter than the narration) to exercise the clip path
  const clipPath = join(jobDir, 'clip-02.mp4');
  await ffmpeg(cfg, ['-f', 'lavfi', '-i', 'testsrc2=s=1280x720:r=24:d=2', '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', clipPath]);
  scenes[1].clipPath = clipPath;

  const outPath = join(jobDir, 'out.mp4');
  const res = await assemble({ script, scenes, outPath }, cfg);
  assert.equal(res.path, outPath);
  assert.ok(existsSync(outPath) && (await stat(outPath)).size > 10_000);
  assert.ok(!existsSync(outPath + '.part'));
  const info = await probe(outPath, cfg);
  const v = info.streams.find((s) => s.codec_type === 'video');
  const a = info.streams.find((s) => s.codec_type === 'audio');
  assert.ok(v && a, 'has video and audio streams');
  assert.equal(v.width, 1920);
  assert.equal(v.height, 1080);
  assert.equal(v.codec_name, 'h264');
  assert.equal(v.pix_fmt, 'yuv420p');
  assert.equal(v.r_frame_rate, '30/1');
  assert.equal(a.codec_name, 'aac');
  const expected = 3 + scenes.reduce((t, s) => t + s.durationSec + 0.6, 0);
  assert.ok(Math.abs(res.durationSec - expected) < 1.5, `duration ${res.durationSec} vs expected ${expected}`);
  assert.ok(Math.abs(Number(v.duration) - expected) < 1.5, `video stream ${v.duration} vs expected ${expected}`);
  if (process.env.STORYREEL_KEEP_TEST_OUTPUT) await copyFile(outPath, process.env.STORYREEL_KEEP_TEST_OUTPUT);
});

test('folder image provider: pending then done', async () => {
  const cfg = mock({ imageProvider: 'folder' });
  const jobDir = join(workDir, 'job-2');
  const script = await generateScript(job, cfg);
  const scene = script.scenes[2];
  const outPath = join(jobDir, 'scene-03.jpg');
  const first = await generateImage({ scene, script, outPath, refPaths: [], jobDir }, cfg);
  assert.equal(first.status, 'pending');
  assert.equal(first.kind, 'needs-attention');
  assert.ok(first.message);
  const prompt = await readFile(join(jobDir, 'inbox', 'scene-03.prompt.txt'), 'utf8');
  assert.ok(prompt.includes(script.styleGuide) && prompt.includes(scene.imagePrompt));
  assert.ok(!existsSync(outPath));
  // a person drops a (differently sized) picture in
  await ffmpeg(cfg, ['-f', 'lavfi', '-i', 'color=c=red:s=800x800', '-frames:v', '1', join(jobDir, 'inbox', 'scene-03.png')]);
  const second = await generateImage({ scene, script, outPath, refPaths: [], jobDir }, cfg);
  assert.deepEqual(second, { status: 'done', path: outPath });
  const s = (await probe(outPath, cfg)).streams[0];
  assert.deepEqual([s.width, s.height, s.codec_name], [1920, 1080, 'mjpeg']);
});

test('folder clip provider: daily budget, skip rules, normalisation', async () => {
  const budgetDir = join(workDir, 'budget');
  const cfg = mock({ workDir: budgetDir, clipProvider: 'folder', clipDailyBudget: 1 });
  const jobDir = join(budgetDir, 'job-3');
  const script = await generateScript({ ...job, style: 'animated' }, cfg);
  const [m1, m2] = script.scenes.filter((s) => s.motion);
  const still = script.scenes.find((s) => !s.motion);
  const call = (scene) => generateClip({ scene, script, imagePath: join(jobDir, 'x.jpg'), outPath: join(jobDir, `clip-${scene.n}.mp4`), jobDir }, cfg);
  assert.deepEqual(await call(still), { status: 'skipped' });
  const r1 = await call(m1);
  assert.equal(r1.status, 'pending');
  assert.equal(r1.kind, 'needs-attention');
  const r2 = await call(m2);
  assert.equal(r2.status, 'pending');
  assert.equal(r2.kind, 'waiting-credits');
  // asking again for the first scene does not spend more budget or change its state
  assert.equal((await call(m1)).kind, 'needs-attention');
  assert.equal(JSON.parse(await readFile(join(budgetDir, 'clip-budget.json'), 'utf8')).count, 1);
  // drop a clip in: normalised to 1920x1080 30fps h264, no audio
  const nn = String(m1.n).padStart(2, '0');
  await ffmpeg(cfg, ['-f', 'lavfi', '-i', 'testsrc2=s=640x480:r=24:d=1', '-f', 'lavfi', '-i', 'sine=d=1', '-shortest', '-pix_fmt', 'yuv420p', join(jobDir, 'inbox', `scene-${nn}.mp4`)]);
  const done = await call(m1);
  assert.equal(done.status, 'done');
  const info = await probe(done.path, cfg);
  assert.equal(info.streams.length, 1);
  assert.deepEqual([info.streams[0].width, info.streams[0].height, info.streams[0].codec_name, info.streams[0].r_frame_rate], [1920, 1080, 'h264', '30/1']);
});
