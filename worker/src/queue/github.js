// Small GitHub REST client for the StoryReel queue. No dependencies: global fetch only.
import { readFile } from 'node:fs/promises';
import { extname } from 'node:path';

export const STATUS_STAGES = [
  'queued', 'scripting', 'awaiting-approval', 'rendering',
  'waiting-credits', 'needs-attention', 'done', 'failed',
];

/** The nine labels from the contract. */
export const LABELS = [
  { name: 'job', color: '5319e7', description: 'StoryReel video job' },
  { name: 'status:queued', color: 'c5def5', description: 'Waiting for the worker' },
  { name: 'status:scripting', color: 'bfd4f2', description: 'Writing the script and drawing scenes' },
  { name: 'status:awaiting-approval', color: 'fbca04', description: 'Storyboard ready, waiting for /approve' },
  { name: 'status:rendering', color: '1d76db', description: 'Narration, clips and assembly' },
  { name: 'status:waiting-credits', color: 'f9d0c4', description: 'Daily budget used up, will retry' },
  { name: 'status:needs-attention', color: 'd93f0b', description: 'A person must act' },
  { name: 'status:done', color: '0e8a16', description: 'Video finished' },
  { name: 'status:failed', color: 'b60205', description: 'Job failed, comment /retry' },
];

const CONTENT_TYPES = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp',
  '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm', '.wav': 'audio/wav',
  '.json': 'application/json', '.txt': 'text/plain',
};

export function contentTypeFor(name) {
  return CONTENT_TYPES[extname(name).toLowerCase()] || 'application/octet-stream';
}

/** True for errors thrown by this client because of a GitHub rate limit. */
export function isRateLimitError(err) {
  return Boolean(err && typeof err.retryAfterSeconds === 'number');
}

export class GitHubClient {
  /**
   * @param {{ owner: string, repo: string, token: string, fetchImpl?: typeof fetch,
   *           apiBase?: string, uploadBase?: string, userAgent?: string }} opts
   */
  constructor({ owner, repo, token, fetchImpl, apiBase, uploadBase, userAgent } = {}) {
    this.owner = owner;
    this.repo = repo;
    this.token = token;
    this.fetchImpl = fetchImpl || globalThis.fetch;
    this.apiBase = apiBase || 'https://api.github.com';
    this.uploadBase = uploadBase || 'https://uploads.github.com';
    this.userAgent = userAgent || 'storyreel-worker';
  }

  get repoPath() {
    return `/repos/${encodeURIComponent(this.owner)}/${encodeURIComponent(this.repo)}`;
  }

  /**
   * @param {string} method
   * @param {string} url absolute URL, or a path appended to apiBase
   * @param {{ body?: unknown, rawBody?: Uint8Array, contentType?: string, allow404?: boolean }} [opts]
   * @returns {Promise<any>} parsed JSON, or null for empty responses (and for 404 when allow404)
   */
  async request(method, url, opts = {}) {
    const full = url.startsWith('http') ? url : this.apiBase + url;
    const headers = {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': this.userAgent,
      Authorization: `Bearer ${this.token}`,
    };
    let body;
    if (opts.rawBody !== undefined) {
      body = opts.rawBody;
      headers['Content-Type'] = opts.contentType || 'application/octet-stream';
      headers['Content-Length'] = String(opts.rawBody.byteLength);
    } else if (opts.body !== undefined) {
      body = JSON.stringify(opts.body);
      headers['Content-Type'] = 'application/json';
    }
    const res = await this.fetchImpl(full, { method, headers, body });
    if (res.status === 404 && opts.allow404) return null;
    if (res.status < 200 || res.status >= 300) {
      let text = '';
      try { text = await res.text(); } catch { /* ignore */ }
      text = text.replace(/\s+/g, ' ').trim().slice(0, 300);
      const path = full.replace(/^https?:\/\/[^/]+/, '').split('?')[0];
      const err = new Error(`GitHub ${method} ${path} failed: ${res.status}${text ? ' ' + text : ''}`);
      err.status = res.status;
      err.body = text;
      if (res.status === 403 || res.status === 429) {
        const h = (k) => (res.headers && typeof res.headers.get === 'function' ? res.headers.get(k) : null);
        const retryAfter = Number(h('retry-after'));
        const remaining = h('x-ratelimit-remaining');
        const reset = Number(h('x-ratelimit-reset'));
        if (h('retry-after') !== null && Number.isFinite(retryAfter)) {
          err.retryAfterSeconds = Math.max(1, Math.ceil(retryAfter));
        } else if (remaining === '0' && Number.isFinite(reset) && reset > 0) {
          err.retryAfterSeconds = Math.max(1, Math.ceil(reset - Date.now() / 1000) + 1);
        } else if (res.status === 429 || /secondary rate limit/i.test(text)) {
          err.retryAfterSeconds = 60;
        }
      }
      throw err;
    }
    if (res.status === 204) return null;
    const text = await res.text();
    if (!text) return null;
    try { return JSON.parse(text); } catch { return text; }
  }

  /** GET every page of a list endpoint. */
  async paginate(path) {
    const out = [];
    const sep = path.includes('?') ? '&' : '?';
    for (let page = 1; page <= 50; page++) {
      const items = await this.request('GET', `${path}${sep}per_page=100&page=${page}`);
      if (!Array.isArray(items)) break;
      out.push(...items);
      if (items.length < 100) break;
    }
    return out;
  }

  /** Open issues labelled `job`, oldest first (pull requests excluded). */
  async listJobIssues() {
    const items = await this.paginate(`${this.repoPath}/issues?state=open&labels=job&sort=created&direction=asc`);
    return items.filter((i) => !i.pull_request);
  }

  getIssue(number) {
    return this.request('GET', `${this.repoPath}/issues/${number}`);
  }

  listComments(number) {
    return this.paginate(`${this.repoPath}/issues/${number}/comments`);
  }

  createComment(number, body) {
    return this.request('POST', `${this.repoPath}/issues/${number}/comments`, { body: { body } });
  }

  updateComment(commentId, body) {
    return this.request('PATCH', `${this.repoPath}/issues/comments/${commentId}`, { body: { body } });
  }

  /** Remove any `status:*` label, add `status:<stage>`, keep `job` and every other label. */
  async setStatusLabel(number, stage) {
    const issue = await this.getIssue(number);
    const names = (issue.labels || []).map((l) => (typeof l === 'string' ? l : l.name)).filter(Boolean);
    const keep = names.filter((n) => !n.toLowerCase().startsWith('status:'));
    if (!keep.includes('job')) keep.unshift('job');
    const labels = [...keep, `status:${stage}`];
    await this.request('PUT', `${this.repoPath}/issues/${number}/labels`, { body: { labels } });
    return labels;
  }

  closeIssue(number) {
    return this.request('PATCH', `${this.repoPath}/issues/${number}`, { body: { state: 'closed' } });
  }

  /** Release with tag `job-<n>`: published (not draft), prerelease, never "latest". */
  async getOrCreateRelease(number) {
    const tag = `job-${number}`;
    const found = await this.request('GET', `${this.repoPath}/releases/tags/${tag}`, { allow404: true });
    if (found) return found;
    return this.request('POST', `${this.repoPath}/releases`, {
      body: {
        tag_name: tag,
        name: `StoryReel job ${number}`,
        body: `Assets for StoryReel job #${number}.`,
        draft: false,
        prerelease: true,
        make_latest: 'false',
      },
    });
  }

  publicAssetUrl(tag, name) {
    return `https://github.com/${this.owner}/${this.repo}/releases/download/${tag}/${name}`;
  }

  /**
   * Upload a file as a release asset, replacing an existing asset of the same name.
   * @param {{ id: number, tag_name: string }} release
   * @returns {Promise<{ name: string, url: string }>} url is the contract's public URL form
   */
  async uploadAsset(release, name, filePath, contentType) {
    const existing = await this.paginate(`${this.repoPath}/releases/${release.id}/assets`);
    for (const a of existing) {
      if (a.name === name) await this.request('DELETE', `${this.repoPath}/releases/assets/${a.id}`);
    }
    const data = await readFile(filePath);
    await this.request(
      'POST',
      `${this.uploadBase}${this.repoPath}/releases/${release.id}/assets?name=${encodeURIComponent(name)}`,
      { rawBody: data, contentType: contentType || contentTypeFor(name) },
    );
    return { name, url: this.publicAssetUrl(release.tag_name, name) };
  }

  /** Create whichever of the nine contract labels are missing. */
  async ensureLabels() {
    const have = new Set((await this.paginate(`${this.repoPath}/labels`)).map((l) => l.name.toLowerCase()));
    const created = [];
    const existing = [];
    for (const label of LABELS) {
      if (have.has(label.name.toLowerCase())) { existing.push(label.name); continue; }
      await this.request('POST', `${this.repoPath}/labels`, { body: label });
      created.push(label.name);
    }
    return { created, existing };
  }

  /** Login of the token's user (used by --check). */
  async whoami() {
    const u = await this.request('GET', '/user');
    return u && u.login;
  }
}
