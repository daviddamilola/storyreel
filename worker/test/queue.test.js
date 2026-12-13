import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GitHubClient } from '../src/queue/github.js';
import { buildStatusBody, parseCommand, parseIssueBody, parseStatusBody, STATUS_MARKER } from '../src/queue/parse.js';
import { processJob } from '../src/queue/processor.js';
import { acquireLock, missingConfig, runOnce } from '../src/queue/loop.js';
import { statePath } from '../src/queue/store.js';

const BODY = `### Topic

David and Goliath, 1 Samuel 17

### Age range

3-7

### Style

picture-book

### Length

short

### Notes

_No response_
`;

class FakeGitHub {
  constructor(owner = 'owner', repo = 'storyreel') {
    this.owner = owner; this.repo = repo;
    this.issues = new Map(); this.comments = []; this.releases = new Map();
    this.nextId = 100; this.writes = 0; this.labelHistory = []; this.created = 0; this.updated = 0;
  }
  addIssue(number, login, body = BODY) {
    const issue = { number, body, user: { login }, labels: [{ name: 'job' }, { name: 'status:queued' }], state: 'open', created_at: `2026-01-0${number}T00:00:00Z` };
    this.issues.set(number, issue);
    return issue;
  }
  userComment(number, login, body) {
    const c = { id: this.nextId++, number, body, user: { login } };
    this.comments.push(c);
    return c;
  }
  async listJobIssues() { return [...this.issues.values()].filter((i) => i.state === 'open'); }
  async getIssue(n) { return this.issues.get(n); }
  async listComments(n) { return this.comments.filter((c) => c.number === n).map((c) => ({ ...c })); }
  async createComment(n, body) { this.writes++; this.created++; return this.userComment(n, 'alice', body); }
  async updateComment(id, body) { this.writes++; this.updated++; this.comments.find((c) => c.id === id).body = body; }
  async setStatusLabel(n, stage) {
    this.writes++; this.labelHistory.push(stage);
    const issue = this.issues.get(n);
    issue.labels = [...issue.labels.filter((l) => !l.name.startsWith('status:')), { name: `status:${stage}` }];
  }
  async closeIssue(n) { this.writes++; this.issues.get(n).state = 'closed'; }
  async getOrCreateRelease(n) {
    const tag = `job-${n}`;
    if (!this.releases.has(tag)) { this.writes++; this.releases.set(tag, { id: n, tag_name: tag, assets: new Map(), uploads: [] }); }
    return this.releases.get(tag);
  }
  async uploadAsset(release, name, filePath) {
    this.writes++;
    assert.ok(existsSync(filePath), `asset file exists: ${filePath}`);
    release.assets.set(name, readFileSync(filePath, 'utf8'));
    release.uploads.push(name);
    return { name, url: `https://github.com/${this.owner}/${this.repo}/releases/download/${release.tag_name}/${name}` };
  }
  async ensureLabels() { return { created: [], existing: [] }; }
  status(n) {
    const found = this.comments.filter((c) => c.number === n && c.body.startsWith(STATUS_MARKER));
    assert.equal(found.length, 1, 'exactly one status comment');
    return parseStatusBody(found[0].body);
  }
  labels(n) { return this.issues.get(n).labels.map((l) => l.name); }
}

function fakeMedia(opts = {}) {
  const m = {
    calls: { script: 0, image: [], narration: [], clip: [], assemble: 0 },
    imagePending: opts.imagePending || null, // { n, kind, message }
    throwOn: opts.throwOn || null, // 'narration'
    refs: {},
    async generateScript(req) {
      m.calls.script++;
      return {
        title: `Story of ${req.topic}`, styleGuide: 'soft', characters: [{ name: 'David', description: 'a boy' }],
        scenes: [1, 2, 3].map((n) => ({ n, narration: `Scene ${n}.`, imagePrompt: `prompt ${n}`, motion: n === 2 })),
      };
    },
    async generateImage({ scene, outPath, refPaths }) {
      if (m.imagePending && m.imagePending.n === scene.n) {
        m.calls.image.push(`${scene.n}:pending`);
        return { status: 'pending', kind: m.imagePending.kind, message: m.imagePending.message };
      }
      m.calls.image.push(scene.n);
      m.refs[scene.n] = refPaths;
      writeFileSync(outPath, `img-${scene.n}-v${m.calls.image.filter((x) => x === scene.n).length}`);
      return { status: 'done', path: outPath };
    },
    async generateNarration({ text, outPath }) {
      if (m.throwOn === 'narration') throw new Error('tts exploded with token SECRET-TOKEN\n    at stack line');
      m.calls.narration.push(text);
      writeFileSync(outPath, 'wav');
      return { path: outPath, durationSec: 2.5 };
    },
    async generateClip({ scene }) { m.calls.clip.push(scene.n); return { status: 'skipped' }; },
    async assemble({ scenes, outPath }) {
      m.calls.assemble++;
      assert.ok(scenes.every((s) => s.imagePath && s.audioPath && s.durationSec === 2.5 && s.clipPath === null));
      writeFileSync(outPath, 'mp4');
      return { path: outPath, durationSec: 7.5 };
    },
  };
  return m;
}

function setup(cfgOver = {}, mediaOpts = {}) {
  const github = new FakeGitHub();
  const media = fakeMedia(mediaOpts);
  const logs = [];
  const cfg = {
    owner: 'owner', repo: 'storyreel', githubToken: 'SECRET-TOKEN', allowedUsers: ['alice'], autoApprove: false,
    workDir: mkdtempSync(join(tmpdir(), 'storyreel-q-')), ...cfgOver,
  };
  return { github, media, cfg, logs, deps: { cfg, github, media, log: (s) => logs.push(s) } };
}

// ---------- parse ----------

test('parse: issue body with _No response_ and defaults', () => {
  assert.deepEqual(parseIssueBody(BODY), {
    topic: 'David and Goliath, 1 Samuel 17', age: '3-7', style: 'picture-book', length: 'short', notes: '',
  });
  const r = parseIssueBody('### Topic\n\nNoah\n\n### Style\n\nanimated\n\n### Length\n\nmedium\n\n### Notes\n\nKeep it gentle\nplease');
  assert.deepEqual(r, { topic: 'Noah', age: '3-7', style: 'animated', length: 'medium', notes: 'Keep it gentle\nplease' });
});

test('parse: missing headings use defaults, values are clamped', () => {
  const r = parseIssueBody(`### Topic\r\n\r\n${'x'.repeat(1000)}\r\n\r\n### Notes\r\n\r\n${'n'.repeat(5000)}`);
  assert.equal(r.topic.length, 300);
  assert.equal(r.notes.length, 1000);
  assert.equal(r.style, 'picture-book');
  assert.equal(r.length, 'short');
  assert.equal(r.age, '3-7');
  assert.equal(parseIssueBody('### Topic\n\nJonah\n\n### Style\n\nweird').style, 'picture-book');
});

test('parse: empty topic rejected', () => {
  assert.throws(() => parseIssueBody('### Topic\n\n_No response_\n\n### Notes\n\nhi'), /topic/i);
  assert.throws(() => parseIssueBody(''), /topic/i);
  assert.throws(() => parseIssueBody('just some text'), /topic/i);
});

test('parse: status comment round trip', () => {
  const status = {
    stage: 'scripting', progress: 0.25, message: 'Drawing', updatedAt: '2026-01-01T00:00:00.000Z', title: 'T',
    storyboard: [{ n: 1, narration: 'Once ``` upon', imageUrl: null, motion: false }], videoUrl: null, durationSec: null, error: null,
  };
  const body = buildStatusBody(status);
  assert.ok(body.startsWith('<!-- storyreel:status -->\n```json\n{'));
  assert.ok(body.endsWith('}\n```'));
  assert.deepEqual(parseStatusBody(body), status);
  assert.equal(parseStatusBody('/approve'), null);
  assert.equal(parseStatusBody('<!-- storyreel:status -->\n```json\nnot json\n```'), null);
});

test('parse: commands', () => {
  assert.deepEqual(parseCommand('/approve'), { type: 'approve' });
  assert.deepEqual(parseCommand('  /APPROVE \n'), { type: 'approve' });
  assert.deepEqual(parseCommand('/Regenerate 2'), { type: 'regenerate', n: 2 });
  assert.deepEqual(parseCommand('/retry'), { type: 'retry' });
  assert.deepEqual(parseCommand('/cancel'), { type: 'cancel' });
  for (const bad of ['/approve please', 'please /approve', '/regenerate', '/regenerate two', '/regenerate 0', '/regenerate 2 3', '/approve\n/cancel', 'approve', '']) {
    assert.equal(parseCommand(bad), null, bad);
  }
});

// ---------- processor ----------

test('autoApprove: queued -> done in one call', async () => {
  const { github, media, deps, cfg } = setup({ autoApprove: true });
  const issue = github.addIssue(1, 'Alice'); // case-insensitive match
  const res = await processJob(issue, deps);
  assert.equal(res.stage, 'done');
  assert.deepEqual(github.labelHistory, ['scripting', 'rendering', 'done']);
  assert.deepEqual(github.labels(1), ['job', 'status:done']);
  assert.equal(github.created, 1, 'one status comment created');
  assert.ok(github.updated > 3, 'and edited in place');
  assert.equal(github.comments.length, 1);
  const rel = github.releases.get('job-1');
  assert.deepEqual(rel.uploads, ['scene-01.jpg', 'scene-02.jpg', 'scene-03.jpg', 'storyreel-1.mp4']);
  assert.equal(github.issues.get(1).state, 'closed');
  const s = github.status(1);
  assert.equal(s.stage, 'done');
  assert.equal(s.progress, 1);
  assert.equal(s.videoUrl, 'https://github.com/owner/storyreel/releases/download/job-1/storyreel-1.mp4');
  assert.equal(s.durationSec, 7.5);
  assert.equal(s.error, null);
  assert.equal(s.title, 'Story of David and Goliath, 1 Samuel 17');
  assert.deepEqual(s.storyboard[1], { n: 2, narration: 'Scene 2.', imageUrl: 'https://github.com/owner/storyreel/releases/download/job-1/scene-02.jpg', motion: true });
  assert.deepEqual(media.calls.image, [1, 2, 3]);
  assert.deepEqual(media.refs[1], []);
  assert.equal(media.refs[2].length, 1);
  assert.ok(media.refs[2][0].endsWith('scene-01.jpg'));
  assert.equal(media.calls.narration.length, 3);
  assert.deepEqual(media.calls.clip, [1, 2, 3]);
  assert.equal(media.calls.assemble, 1);
  const state = JSON.parse(readFileSync(statePath(cfg, 1), 'utf8'));
  assert.equal(state.request.topic, 'David and Goliath, 1 Samuel 17');
  assert.equal(state.scenes.length, 3);
  assert.ok(!existsSync(`${statePath(cfg, 1)}.${process.pid}.tmp`));
});

test('without autoApprove: waits, ignores a stranger, continues on /approve', async () => {
  const { github, media, deps } = setup();
  const issue = github.addIssue(1, 'alice');
  assert.equal((await processJob(issue, deps)).stage, 'awaiting-approval');
  assert.deepEqual(github.labelHistory, ['scripting', 'awaiting-approval']);
  assert.equal(github.status(1).progress, 0.5);
  assert.ok(github.status(1).storyboard.every((s) => s.imageUrl));
  assert.equal(media.calls.narration.length, 0);

  const before = github.writes;
  await processJob(issue, deps);
  assert.equal(github.writes, before, 'an idle poll writes nothing');

  github.userComment(1, 'mallory', '/approve');
  assert.equal((await processJob(issue, deps)).stage, 'awaiting-approval');
  assert.equal(github.writes, before);
  assert.equal(github.issues.get(1).state, 'open');

  github.userComment(1, 'alice', '/approve please');
  assert.equal((await processJob(issue, deps)).stage, 'awaiting-approval');

  github.userComment(1, 'ALICE', '/Approve');
  assert.equal((await processJob(issue, deps)).stage, 'done');
  assert.deepEqual(github.labelHistory, ['scripting', 'awaiting-approval', 'rendering', 'done']);
  assert.equal(github.issues.get(1).state, 'closed');
  assert.equal(github.created, 1);
  assert.deepEqual(media.calls.image, [1, 2, 3]);
});

test('issue from a non-allowed author causes zero GitHub writes', async () => {
  const { github, media, deps, cfg, logs } = setup({ autoApprove: true });
  const issue = github.addIssue(1, 'mallory');
  const res = await processJob(issue, deps);
  assert.equal(res.skipped, 'not-allowed');
  assert.equal(github.writes, 0);
  assert.equal(media.calls.script, 0);

  const res2 = await processJob(github.addIssue(2, 'alice'), { ...deps, cfg: { ...cfg, allowedUsers: [] } });
  assert.equal(res2.skipped, 'no-allowed-users');
  assert.equal(github.writes, 0);
  assert.ok(logs.some((l) => /WARNING.*ALLOWED_USERS/.test(l)));
});

test('pending image sets the label and resumes without redoing finished scenes', async () => {
  const { github, media, deps } = setup({ autoApprove: true }, { imagePending: { n: 2, kind: 'needs-attention', message: 'Drop scene-02.png in the inbox.' } });
  const issue = github.addIssue(1, 'alice');
  assert.equal((await processJob(issue, deps)).stage, 'needs-attention');
  assert.deepEqual(github.labels(1), ['job', 'status:needs-attention']);
  let s = github.status(1);
  assert.equal(s.message, 'Drop scene-02.png in the inbox.');
  assert.ok(s.storyboard[0].imageUrl);
  assert.equal(s.storyboard[1].imageUrl, null);
  assert.deepEqual(media.calls.image, [1, '2:pending']);

  const before = github.writes;
  await processJob(issue, deps); // still pending: retried, nothing new written
  assert.equal(github.writes, before);
  assert.deepEqual(media.calls.image, [1, '2:pending', '2:pending']);

  media.imagePending = null;
  assert.equal((await processJob(issue, deps)).stage, 'done');
  assert.deepEqual(media.calls.image, [1, '2:pending', '2:pending', 2, 3]);
  assert.equal(media.calls.script, 1);
  assert.deepEqual(github.labelHistory, ['scripting', 'needs-attention', 'scripting', 'rendering', 'done']);
  assert.equal(github.created, 1);
});

test('waiting-credits kind is used as the label', async () => {
  const { github, deps } = setup({ autoApprove: true }, { imagePending: { n: 1, kind: 'waiting-credits', message: 'Budget used up.' } });
  assert.equal((await processJob(github.addIssue(1, 'alice'), deps)).stage, 'waiting-credits');
  assert.deepEqual(github.labels(1), ['job', 'status:waiting-credits']);
});

test('a thrown media error fails the job and /retry resumes', async () => {
  const { github, media, deps } = setup({ autoApprove: true }, { throwOn: 'narration' });
  const issue = github.addIssue(1, 'alice');
  assert.equal((await processJob(issue, deps)).stage, 'failed');
  let s = github.status(1);
  assert.equal(s.stage, 'failed');
  assert.match(s.error, /tts exploded/);
  assert.ok(!s.error.includes('SECRET-TOKEN'), 'token is redacted');
  assert.ok(!s.error.includes('stack line'), 'no stack');
  assert.deepEqual(github.labels(1), ['job', 'status:failed']);
  assert.equal(github.issues.get(1).state, 'open');

  const before = github.writes;
  media.throwOn = null;
  await processJob(issue, deps); // no /retry yet: stays failed
  assert.equal(github.writes, before);
  github.userComment(1, 'mallory', '/retry');
  assert.equal((await processJob(issue, deps)).stage, 'failed');

  github.userComment(1, 'alice', '/retry');
  assert.equal((await processJob(issue, deps)).stage, 'done');
  s = github.status(1);
  assert.equal(s.error, null);
  assert.equal(media.calls.script, 1);
  assert.deepEqual(media.calls.image, [1, 2, 3], 'images not redone');
  assert.equal(media.calls.narration.length, 3);
  assert.deepEqual(github.labelHistory, ['scripting', 'rendering', 'failed', 'rendering', 'done']);
});

test('/regenerate 2 regenerates only scene 2 and stays awaiting approval', async () => {
  const { github, media, deps } = setup();
  const issue = github.addIssue(1, 'alice');
  await processJob(issue, deps);
  github.userComment(1, 'mallory', '/regenerate 1');
  github.userComment(1, 'alice', '/regenerate 2');
  assert.equal((await processJob(issue, deps)).stage, 'awaiting-approval');
  assert.deepEqual(media.calls.image, [1, 2, 3, 2]);
  const rel = github.releases.get('job-1');
  assert.deepEqual(rel.uploads, ['scene-01.jpg', 'scene-02.jpg', 'scene-03.jpg', 'scene-02.jpg']);
  assert.equal(rel.assets.get('scene-02.jpg'), 'img-2-v2');
  assert.deepEqual(github.labelHistory, ['scripting', 'awaiting-approval']);
  assert.ok(github.status(1).storyboard[1].imageUrl);
  await processJob(issue, deps); // command not handled twice
  assert.deepEqual(media.calls.image, [1, 2, 3, 2]);
});

test('/cancel fails with error "cancelled" and closes the issue', async () => {
  const { github, deps } = setup();
  const issue = github.addIssue(1, 'alice');
  await processJob(issue, deps);
  github.userComment(1, 'alice', '/cancel');
  assert.equal((await processJob(issue, deps)).stage, 'failed');
  assert.equal(github.status(1).error, 'cancelled');
  assert.equal(github.issues.get(1).state, 'closed');
});

test('empty topic fails the job with a clear message', async () => {
  const { github, deps } = setup();
  const issue = github.addIssue(1, 'alice', '### Topic\n\n_No response_');
  assert.equal((await processJob(issue, deps)).stage, 'failed');
  assert.match(github.status(1).error, /no topic/i);
});

test('a rate-limit error is rethrown and does not fail the job; runOnce reports the backoff', async () => {
  const { github, deps } = setup({ autoApprove: true });
  const issue = github.addIssue(1, 'alice');
  const real = github.uploadAsset.bind(github);
  let limited = true;
  github.uploadAsset = async (...a) => {
    if (limited) throw Object.assign(new Error('GitHub POST failed: 403 rate limit'), { status: 403, retryAfterSeconds: 42 });
    return real(...a);
  };
  await assert.rejects(processJob(issue, deps), (e) => e.retryAfterSeconds === 42);
  assert.ok(!github.labelHistory.includes('failed'));
  assert.deepEqual(await runOnce(deps), { processed: 0, retryAfterSeconds: 42 });
  limited = false;
  const res = await runOnce(deps);
  assert.equal(res.retryAfterSeconds, null);
  assert.equal(github.status(1).stage, 'done');
});

// ---------- loop helpers ----------

test('loop: missing config and lock file', () => {
  assert.deepEqual(missingConfig({ owner: '', githubToken: '', allowedUsers: [] }), ['STORYREEL_OWNER', 'GITHUB_TOKEN', 'STORYREEL_ALLOWED_USERS']);
  assert.deepEqual(missingConfig({ owner: 'o', githubToken: 't', allowedUsers: ['a'] }), []);
  const dir = mkdtempSync(join(tmpdir(), 'storyreel-lock-'));
  writeFileSync(join(dir, 'worker.lock'), JSON.stringify({ pid: process.ppid })); // a live other process
  assert.throws(() => acquireLock(dir), /Another StoryReel worker/);
  writeFileSync(join(dir, 'worker.lock'), JSON.stringify({ pid: 2 ** 30 })); // dead process: stale
  const lock = acquireLock(dir);
  lock.release();
  assert.ok(!existsSync(join(dir, 'worker.lock')));
});

// ---------- real client against a fake fetch ----------

test('GitHubClient: headers, label replacement, release and asset upload', async () => {
  const calls = [];
  const res = (status, json, headers = {}) => ({
    status, ok: status >= 200 && status < 300,
    headers: { get: (k) => headers[k.toLowerCase()] ?? null },
    text: async () => (json === undefined ? '' : typeof json === 'string' ? json : JSON.stringify(json)),
  });
  let releaseExists = false;
  const fetchImpl = async (url, init) => {
    const u = new URL(url);
    calls.push({ method: init.method, host: u.host, path: u.pathname, search: u.search, headers: init.headers, body: init.body });
    const key = `${init.method} ${u.pathname}`;
    if (key === 'GET /repos/o/r/issues/7') return res(200, { number: 7, labels: [{ name: 'job' }, { name: 'status:queued' }, { name: 'bug' }, { name: 'Status:Old' }] });
    if (key === 'PUT /repos/o/r/issues/7/labels') return res(200, []);
    if (key === 'GET /repos/o/r/releases/tags/job-7') return releaseExists ? res(200, { id: 55, tag_name: 'job-7' }) : res(404, { message: 'Not Found' });
    if (key === 'POST /repos/o/r/releases') { releaseExists = true; return res(201, { id: 55, tag_name: 'job-7' }); }
    if (key === 'GET /repos/o/r/releases/55/assets') return res(200, [{ id: 9, name: 'scene-01.jpg' }, { id: 10, name: 'other.jpg' }]);
    if (key === 'DELETE /repos/o/r/releases/assets/9') return res(204);
    if (key === 'POST /repos/o/r/releases/55/assets') return res(201, { id: 11 });
    if (key === 'GET /repos/o/r/issues/8') return res(403, 'rate limited tok123', { 'retry-after': '17' });
    if (key === 'GET /repos/o/r/issues/9') return res(500, `boom ${'x'.repeat(1000)}`);
    return res(404, { message: 'Not Found' });
  };
  const gh = new GitHubClient({ owner: 'o', repo: 'r', token: 'tok123', fetchImpl });

  const labels = await gh.setStatusLabel(7, 'scripting');
  assert.deepEqual(labels, ['job', 'bug', 'status:scripting']);
  const put = calls.find((c) => c.method === 'PUT');
  assert.deepEqual(JSON.parse(put.body), { labels: ['job', 'bug', 'status:scripting'] });
  assert.equal(put.host, 'api.github.com');
  assert.equal(put.headers.Accept, 'application/vnd.github+json');
  assert.equal(put.headers['X-GitHub-Api-Version'], '2022-11-28');
  assert.equal(put.headers.Authorization, 'Bearer tok123');
  assert.ok(put.headers['User-Agent']);

  const release = await gh.getOrCreateRelease(7);
  assert.equal(release.id, 55);
  const create = JSON.parse(calls.find((c) => c.method === 'POST' && c.path === '/repos/o/r/releases').body);
  assert.equal(create.tag_name, 'job-7');
  assert.equal(create.draft, false);
  assert.equal(create.prerelease, true);
  assert.equal(create.make_latest, 'false');
  const n = calls.length;
  await gh.getOrCreateRelease(7);
  assert.equal(calls.length, n + 1, 'second time is a single GET');

  const file = join(mkdtempSync(join(tmpdir(), 'storyreel-gh-')), 'x.jpg');
  writeFileSync(file, 'jpegbytes');
  const asset = await gh.uploadAsset(release, 'scene-01.jpg', file);
  assert.equal(asset.url, 'https://github.com/o/r/releases/download/job-7/scene-01.jpg');
  const del = calls.findIndex((c) => c.method === 'DELETE');
  const up = calls.findIndex((c) => c.host === 'uploads.github.com');
  assert.ok(del >= 0 && up > del, 'old asset deleted before upload');
  assert.equal(calls.filter((c) => c.method === 'DELETE').length, 1);
  assert.equal(calls[up].method, 'POST');
  assert.equal(calls[up].path, '/repos/o/r/releases/55/assets');
  assert.equal(calls[up].search, '?name=scene-01.jpg');
  assert.equal(calls[up].headers['Content-Type'], 'image/jpeg');
  assert.equal(Buffer.from(calls[up].body).toString(), 'jpegbytes');
  assert.equal(calls[up].headers.Authorization, 'Bearer tok123');

  await assert.rejects(gh.getIssue(8), (e) => e.status === 403 && e.retryAfterSeconds === 17);
  await assert.rejects(gh.getIssue(9), (e) => e.status === 500 && e.retryAfterSeconds === undefined && e.message.length < 450 && e.body.length <= 300);
});
