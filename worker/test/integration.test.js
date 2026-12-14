// Supervisor test: the real queue processor driving the real media pipeline (mock providers)
// against an in-memory GitHub. Proves the two halves fit together and a job reaches "done".
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { loadConfig } from '../src/config.js';
import { processJob } from '../src/queue/processor.js';
import { parseStatusBody } from '../src/queue/parse.js';
import * as media from '../src/media/index.js';

const BODY = `### Topic\n\nDavid and Goliath, 1 Samuel 17\n\n### Age range\n\n3-7\n\n### Style\n\npicture-book\n\n### Length\n\nshort\n\n### Notes\n\n_No response_\n`;

class MemoryGitHub {
  constructor() { this.owner = 'owner'; this.repo = 'storyreel'; this.issue = null; this.comments = []; this.assets = new Map(); this.labelHistory = []; this.id = 1; }
  add(login) { this.issue = { number: 7, body: BODY, user: { login }, labels: [{ name: 'job' }, { name: 'status:queued' }], state: 'open' }; return this.issue; }
  say(login, body) { const c = { id: this.id++, body, user: { login }, author_association: 'OWNER' }; this.comments.push(c); return c; }
  async listJobIssues() { return this.issue.state === 'open' ? [this.issue] : []; }
  async getIssue() { return this.issue; }
  async listComments() { return this.comments.map((c) => ({ ...c })); }
  async createComment(_n, body) { return this.say('dave', body); }
  async updateComment(id, body) { this.comments.find((c) => c.id === id).body = body; }
  async setStatusLabel(_n, stage) { this.labelHistory.push(stage); this.issue.labels = [{ name: 'job' }, { name: `status:${stage}` }]; }
  async closeIssue() { this.issue.state = 'closed'; }
  async getOrCreateRelease(n) { return { id: n, tag_name: `job-${n}` }; }
  async uploadAsset(release, name, filePath) {
    assert.ok(existsSync(filePath) && statSync(filePath).size > 0, `asset ${name} has content`);
    this.assets.set(name, filePath);
    return { name, url: `https://github.com/owner/storyreel/releases/download/${release.tag_name}/${name}` };
  }
  status() { const c = this.comments.filter((x) => x.body.includes('storyreel:status')); assert.equal(c.length, 1); return parseStatusBody(c[0].body); }
}

test('a queued job runs through the real pipeline to a playable video, with approval', async () => {
  const cfg = loadConfig({ owner: 'owner', repo: 'storyreel', githubToken: 'x', allowedUsers: ['dave'], autoApprove: false,
    workDir: mkdtempSync(join(tmpdir(), 'storyreel-int-')), scriptProvider: 'mock', imageProvider: 'mock', ttsProvider: 'mock', clipProvider: 'none', musicProvider: 'none' });
  const gh = new MemoryGitHub();
  const issue = gh.add('dave');
  const deps = { cfg, github: gh, media, log: () => {} };

  await processJob(issue, deps);
  let st = gh.status();
  assert.equal(st.stage, 'awaiting-approval');
  assert.equal(st.storyboard.length, 6);
  assert.ok(st.storyboard.every((s) => s.imageUrl && s.imageUrl.startsWith('https://github.com/owner/storyreel/releases/download/job-7/scene-')));
  assert.ok(gh.assets.has('scene-01.jpg') && gh.assets.has('scene-06.jpg'));

  gh.say('stranger', '/approve');
  await processJob(gh.issue, deps);
  assert.equal(gh.status().stage, 'awaiting-approval', 'a stranger cannot approve');

  gh.say('dave', '/approve');
  await processJob(gh.issue, deps);
  st = gh.status();
  assert.equal(st.stage, 'done', st.error || '');
  assert.equal(st.videoUrl, 'https://github.com/owner/storyreel/releases/download/job-7/storyreel-7.mp4');
  assert.equal(gh.issue.state, 'closed');

  const probe = JSON.parse(execFileSync(cfg.ffprobe, ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', gh.assets.get('storyreel-7.mp4')], { encoding: 'utf8' }));
  const v = probe.streams.find((s) => s.codec_type === 'video');
  assert.equal(`${v.width}x${v.height}`, '1920x1080');
  assert.ok(probe.streams.some((s) => s.codec_type === 'audio'));
  assert.ok(Math.abs(Number(probe.format.duration) - st.durationSec) < 1);
  assert.ok(st.durationSec > 15);
});
