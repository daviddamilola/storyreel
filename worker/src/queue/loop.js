// Poll loop and CLI for the StoryReel worker.
import { mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { GitHubClient, isRateLimitError } from './github.js';
import { processJob } from './processor.js';

const STALE_LOCK_MS = 6 * 60 * 60 * 1000;

export function log(msg) {
  process.stdout.write(`[${new Date().toISOString()}] ${msg}\n`);
}

/** @returns {string[]} names of the settings that must be set before the worker can run */
export function missingConfig(cfg) {
  const missing = [];
  if (!cfg.owner) missing.push('STORYREEL_OWNER');
  if (!cfg.githubToken) missing.push('GITHUB_TOKEN');
  if (!cfg.allowedUsers || cfg.allowedUsers.length === 0) missing.push('STORYREEL_ALLOWED_USERS');
  return missing;
}

/** Required keys per configured provider. */
export function providerReport(cfg) {
  const rows = [
    { kind: 'script', provider: cfg.scriptProvider, needs: cfg.scriptProvider === 'gemini' ? ['GEMINI_API_KEY', cfg.geminiApiKey] : null },
    { kind: 'image', provider: cfg.imageProvider, needs: cfg.imageProvider === 'gemini' ? ['GEMINI_API_KEY', cfg.geminiApiKey] : null },
    { kind: 'tts', provider: cfg.ttsProvider, needs: cfg.ttsProvider === 'command' ? ['STORYREEL_TTS_COMMAND', cfg.ttsCommand] : cfg.ttsProvider === 'voicestudio' ? ['STORYREEL_VOICESTUDIO_VOICE', cfg.voicestudioVoice] : null },
    { kind: 'clip', provider: cfg.clipProvider, needs: cfg.clipProvider === 'gemini' ? ['GEMINI_API_KEY', cfg.geminiApiKey] : null },
    { kind: 'music', provider: cfg.musicProvider || 'none', needs: cfg.musicProvider === 'file' ? ['STORYREEL_MUSIC_FILE', cfg.musicFile] : null },
  ];
  return rows.map((r) => ({
    kind: r.kind,
    provider: r.provider,
    requires: r.needs ? r.needs[0] : null,
    ok: r.needs ? Boolean(r.needs[1]) : true,
  }));
}

/**
 * Take the worker lock. A lock older than 6 hours, or whose process is gone, is ignored.
 * @returns {{ release: () => void, touch: () => void }}
 */
export function acquireLock(workDir) {
  mkdirSync(workDir, { recursive: true });
  const file = join(workDir, 'worker.lock');
  const write = (flag) => writeFileSync(file, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }), { flag });
  try {
    write('wx');
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    let stale = false;
    let pid = 0;
    try {
      stale = Date.now() - statSync(file).mtimeMs > STALE_LOCK_MS;
      pid = Number(JSON.parse(readFileSync(file, 'utf8')).pid) || 0;
    } catch { stale = true; }
    if (!stale && pid && pid !== process.pid) {
      try { process.kill(pid, 0); } catch (e) { if (e.code === 'ESRCH') stale = true; }
    }
    if (!stale) {
      throw new Error(`Another StoryReel worker seems to be running (lock file ${file}, pid ${pid || 'unknown'}). Stop it, or delete the lock file if it is not running.`);
    }
    write('w');
  }
  return {
    touch: () => { try { const now = new Date(); utimesSync(file, now, now); } catch { /* ignore */ } },
    release: () => { try { rmSync(file, { force: true }); } catch { /* ignore */ } },
  };
}

/**
 * One pass: open job issues oldest first, one at a time.
 * @returns {Promise<{ processed: number, retryAfterSeconds: number|null }>}
 */
export async function runOnce(deps) {
  const { github, shouldStop = () => false } = deps;
  const say = deps.log || log;
  let processed = 0;
  try {
    const issues = await github.listJobIssues();
    issues.sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || '')) || a.number - b.number);
    for (const issue of issues) {
      if (shouldStop()) break;
      try {
        const res = await processJob(issue, deps);
        if (!res.skipped) { processed++; say(`job #${issue.number}: ${res.stage}`); }
      } catch (err) {
        if (isRateLimitError(err)) throw err;
        say(`job #${issue.number}: error: ${String(err.message || err).split('\n')[0].slice(0, 300)}`);
      }
    }
  } catch (err) {
    if (isRateLimitError(err)) {
      say(`GitHub rate limit reached, backing off for ${err.retryAfterSeconds}s`);
      return { processed, retryAfterSeconds: err.retryAfterSeconds };
    }
    throw err;
  }
  return { processed, retryAfterSeconds: null };
}

const HELP = `StoryReel worker
  node src/index.js           poll for jobs forever
  node src/index.js --once    one pass, then exit
  node src/index.js --setup   create the job and status labels in the repo
  node src/index.js --check   print a readiness report
`;

/**
 * CLI entry.
 * @param {string[]} argv arguments after the script name
 * @param {{ cfg?: any, github?: any, media?: any }} [inject] for tests
 * @returns {Promise<number>} exit code
 */
export async function main(argv, inject = {}) {
  const args = new Set(argv);
  if (args.has('--help') || args.has('-h')) { process.stdout.write(HELP); return 0; }
  const cfg = inject.cfg || (await import('../config.js')).loadConfig();
  const github = inject.github || new GitHubClient({ owner: cfg.owner, repo: cfg.repo, token: cfg.githubToken });

  if (args.has('--check')) return check(cfg, github);

  if (args.has('--setup')) {
    if (!cfg.owner || !cfg.githubToken) {
      log('Cannot set up: STORYREEL_OWNER and GITHUB_TOKEN must be set (environment or worker/.env).');
      return 2;
    }
    const { created, existing } = await github.ensureLabels();
    log(`Labels in ${cfg.owner}/${cfg.repo}: created ${created.length} (${created.join(', ') || 'none'}), already present ${existing.length} (${existing.join(', ') || 'none'}).`);
    return 0;
  }

  const missing = missingConfig(cfg);
  if (missing.length) {
    log(`Cannot start: ${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} not set (environment or worker/.env). Run with --check for details.`);
    return 2;
  }

  let media = inject.media;
  if (!media) {
    try {
      media = await import('../media/index.js');
    } catch (err) {
      log(`Cannot start: the media module failed to load: ${String(err.message).split('\n')[0]}`);
      return 2;
    }
  }

  let lock;
  try {
    lock = acquireLock(cfg.workDir);
  } catch (err) {
    log(err.message);
    return 3;
  }

  let stopping = false;
  let wake = () => {};
  const onSignal = (sig) => {
    if (stopping) { log(`${sig} again: exiting now.`); lock.release(); process.exit(130); }
    stopping = true;
    log(`${sig} received: finishing the current step, then exiting.`);
    wake();
  };
  const onInt = () => onSignal('SIGINT');
  const onTerm = () => onSignal('SIGTERM');
  process.on('SIGINT', onInt);
  process.on('SIGTERM', onTerm);
  const sleep = (sec) => new Promise((resolve) => {
    if (stopping) return resolve();
    const t = setTimeout(resolve, sec * 1000);
    wake = () => { clearTimeout(t); resolve(); };
  });

  const deps = { cfg, github, media, log, shouldStop: () => stopping };
  const once = args.has('--once');
  const pollSeconds = Number.isFinite(cfg.pollSeconds) && cfg.pollSeconds > 0 ? cfg.pollSeconds : 60;
  let code = 0;
  try {
    log(`StoryReel worker watching ${cfg.owner}/${cfg.repo}${once ? ' (single pass)' : `, polling every ${pollSeconds}s`}.`);
    while (!stopping) {
      lock.touch();
      let wait = pollSeconds;
      try {
        const res = await runOnce(deps);
        if (res.retryAfterSeconds) wait = Math.min(3600, Math.max(pollSeconds, res.retryAfterSeconds + 1));
      } catch (err) {
        log(`Pass failed: ${String(err.message || err).split('\n')[0].slice(0, 300)}`);
        if (once) code = 1;
      }
      if (once) break;
      await sleep(wait);
    }
  } finally {
    process.off('SIGINT', onInt);
    process.off('SIGTERM', onTerm);
    lock.release();
  }
  log('Worker stopped.');
  return code;
}

async function check(cfg, github) {
  const out = (ok, text) => process.stdout.write(`${ok ? 'ok     ' : 'MISSING'}  ${text}\n`);
  let ready = true;
  out(Boolean(cfg.owner), `owner/repo: ${cfg.owner || '(STORYREEL_OWNER not set)'}/${cfg.repo}`);
  out(cfg.allowedUsers.length > 0, `allowed users: ${cfg.allowedUsers.join(', ') || '(STORYREEL_ALLOWED_USERS not set: no job would be processed)'}`);
  out(Boolean(cfg.githubToken), `GitHub token: ${cfg.githubToken ? 'set' : '(GITHUB_TOKEN not set)'}`);
  if (missingConfig(cfg).length) ready = false;
  if (cfg.githubToken) {
    try {
      out(true, `token works: signed in as ${await github.whoami()}`);
    } catch (err) {
      ready = false;
      out(false, `token check failed: ${String(err.message).split('\n')[0].slice(0, 200)}`);
    }
  }
  for (const r of providerReport(cfg)) {
    if (!r.ok) ready = false;
    out(r.ok, `${r.kind} provider: ${r.provider}${r.requires ? ` (needs ${r.requires}: ${r.ok ? 'set' : 'not set'})` : ''}`);
  }
  process.stdout.write(`work dir: ${cfg.workDir}\npoll every ${cfg.pollSeconds}s, auto-approve ${cfg.autoApprove ? 'on' : 'off'}\n`);
  process.stdout.write('Note: ffmpeg is not checked here; the media pipeline reports it when a job runs.\n');
  process.stdout.write(ready ? 'Ready.\n' : 'Not ready.\n');
  return ready ? 0 : 1;
}
