import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { loadConfig } from '../src/config.js';
import * as media from '../src/media/index.js';
import { findVideoOutput } from '../src/media/clip.js';

const FF = process.env.FFMPEG_PATH || 'ffmpeg';
const FP = process.env.FFPROBE_PATH || 'ffprobe';
const tmp = () => mkdtempSync(join(tmpdir(), 'storyreel-clipapi-'));
const ff = (args) => execFileSync(FF, ['-hide_banner', '-loglevel', 'error', '-y', ...args]);

test('findVideoOutput reads inline data and hosted links from differently shaped responses', () => {
  const data = 'A'.repeat(200);
  assert.deepEqual(findVideoOutput({ steps: [{ type: 'thought' }, { type: 'model_output', content: [{ type: 'video', mime_type: 'video/mp4', data }] }] }), { data });
  assert.deepEqual(findVideoOutput({ outputs: [{ mime_type: 'video/mp4', uri: 'https://x/v1beta/files/abc' }] }), { uri: 'https://x/v1beta/files/abc' });
  assert.equal(findVideoOutput({ steps: [{ type: 'text', text: 'sorry' }] }), null);
});

test('gemini clip provider: sends the still and prompt, saves the clip, counts the budget, and reports errors', async () => {
  const dir = tmp();
  const still = join(dir, 'scene-02.jpg');
  const sample = join(dir, 'sample.mp4');
  ff(['-f', 'lavfi', '-i', 'color=c=red:s=1280x720:r=24:d=2', '-frames:v', '1', still]);
  ff(['-f', 'lavfi', '-i', 'testsrc=s=1280x720:r=24:d=2', '-pix_fmt', 'yuv420p', sample]);
  const calls = [];
  let mode = 'inline';
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      calls.push({ method: req.method, url: req.url, key: req.headers['x-goog-api-key'], body: body ? JSON.parse(body) : null });
      const json = (code, o) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
      if (req.url === '/v1beta/interactions') {
        if (mode === 'error') return json(429, { error: { message: 'quota exceeded' } });
        if (mode === 'empty') return json(200, { status: 'completed', steps: [{ type: 'text', text: 'no' }] });
        if (mode === 'uri') return json(200, { steps: [{ type: 'model_output', content: [{ type: 'video', mime_type: 'video/mp4', uri: 'https://example.invalid/v1beta/files/f123' }] }] });
        return json(200, { steps: [{ type: 'model_output', content: [{ type: 'video', mime_type: 'video/mp4', data: readFileSync(sample).toString('base64') }] }] });
      }
      if (req.url === '/v1beta/files/f123') return json(200, { state: 'ACTIVE' });
      if (req.url === '/v1beta/files/f123:download?alt=media') { res.writeHead(200, { 'content-type': 'video/mp4' }); return res.end(readFileSync(sample)); }
      json(404, {});
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const cfg = loadConfig({ workDir: dir, clipProvider: 'gemini', geminiApiKey: 'k-test', geminiBaseUrl: `http://127.0.0.1:${server.address().port}`, clipDailyBudget: 3 });
  const script = { styleGuide: 'graphic novel', characters: [] };
  const scene = { n: 2, narration: 'David walks out.', imagePrompt: 'David in the valley', motion: true };
  try {
    assert.deepEqual(await media.generateClip({ scene: { ...scene, motion: false }, script, imagePath: still, outPath: join(dir, 'skip.mp4'), jobDir: dir }, cfg), { status: 'skipped' });
    assert.equal(calls.length, 0, 'scenes without motion cost nothing');

    const out = join(dir, 'scene-02.mp4');
    const r = await media.generateClip({ scene, script, imagePath: still, outPath: out, jobDir: dir }, cfg);
    assert.equal(r.status, 'done');
    const c = calls[0];
    assert.equal(c.key, 'k-test');
    assert.equal(c.body.model, 'gemini-omni-1.1-flash');
    assert.equal(c.body.input[0].type, 'image');
    assert.equal(c.body.input[0].data, readFileSync(still).toString('base64'));
    assert.match(c.body.input[1].text, /first frame/);
    assert.equal(c.body.response_format.resolution, '720p');
    const probe = JSON.parse(execFileSync(FP, ['-v', 'error', '-show_streams', '-of', 'json', out], { encoding: 'utf8' }));
    assert.equal(probe.streams.length, 1, 'video only, sound removed');
    assert.equal(`${probe.streams[0].width}x${probe.streams[0].height}`, '1920x1080');

    mode = 'uri';
    const r2 = await media.generateClip({ scene, script, imagePath: still, outPath: join(dir, 'uri.mp4'), jobDir: dir }, cfg);
    assert.equal(r2.status, 'done');
    assert.ok(calls.some((x) => x.url === '/v1beta/files/f123:download?alt=media' && x.key === 'k-test'));

    mode = 'error';
    await assert.rejects(media.generateClip({ scene, script, imagePath: still, outPath: join(dir, 'e.mp4'), jobDir: dir }, cfg), /HTTP 429.*quota exceeded/);
    const before = calls.length;
    const r4 = await media.generateClip({ scene, script, imagePath: still, outPath: join(dir, 'b.mp4'), jobDir: dir }, cfg);
    assert.equal(r4.status, 'pending'); assert.equal(r4.kind, 'waiting-credits');
    assert.equal(calls.length, before, 'no request once the daily budget (3) is spent, failed calls included');
    assert.ok(!existsSync(join(dir, 'e.mp4')));

    mode = 'empty';
    await assert.rejects(media.generateClip({ scene, script, imagePath: still, outPath: join(dir, 'n.mp4'), jobDir: dir }, { ...cfg, clipDailyBudget: 99 }), /no video/);
    await assert.rejects(media.generateClip({ scene, script, imagePath: still, outPath: join(dir, 'k.mp4'), jobDir: dir }, { ...cfg, geminiApiKey: '' }), /GEMINI_API_KEY/);
  } finally { server.close(); }
});
