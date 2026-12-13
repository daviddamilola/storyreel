// Job state machine: advances ONE job as far as it can, then returns.
import { existsSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { isRateLimitError } from './github.js';
import { buildStatusBody, parseCommand, parseIssueBody, parseStatusBody } from './parse.js';
import { jobDir, loadState, newScene, newState, saveState } from './store.js';

const PENDING = new Set(['needs-attention', 'waiting-credits']);
const pad = (n) => String(n).padStart(2, '0');
const login = (obj) => String((obj && obj.user && obj.user.login) || '').toLowerCase();

function allowedSet(cfg) {
  return new Set((cfg.allowedUsers || []).map((u) => String(u).toLowerCase()));
}

/** One short line, never containing the token or a stack trace. */
export function shortError(err, cfg) {
  let msg = String((err && err.message) || err || 'unknown error').split('\n')[0];
  for (const secret of [cfg.githubToken, cfg.geminiApiKey]) {
    if (secret) msg = msg.split(secret).join('***');
  }
  msg = msg.replace(/\b(gh[pousr]_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{10,})\b/g, '***');
  return msg.slice(0, 300).trim() || 'unknown error';
}

function buildStatus(state, stage, progress, message, error) {
  const script = state.script;
  return {
    stage,
    progress: Math.round(Math.min(1, Math.max(0, progress)) * 100) / 100,
    message,
    updatedAt: new Date().toISOString(),
    title: (script && script.title) || null,
    storyboard: script
      ? script.scenes.map((s) => {
        const st = state.scenes.find((x) => x.n === s.n);
        return { n: s.n, narration: s.narration, imageUrl: (st && st.imageUrl) || null, motion: Boolean(s.motion) };
      })
      : [],
    videoUrl: state.videoUrl || null,
    durationSec: state.videoUrl ? state.durationSec : null,
    error: error || null,
  };
}

/** Write the status label (only when it changes) and the single status comment (only when it changes). */
async function setStatus(ctx, stage, progress, message, error = null) {
  const { state, github, cfg } = ctx;
  const status = buildStatus(state, stage, progress, message, error);
  const key = JSON.stringify({ ...status, updatedAt: null });
  state.progress = status.progress;
  state.error = error || null;
  if (state.stage !== stage) {
    await github.setStatusLabel(state.number, stage);
    state.stage = stage;
    await saveState(cfg, state);
  }
  if (key !== state.lastStatusKey || !state.statusCommentId) {
    const body = buildStatusBody(status);
    if (state.statusCommentId) {
      await github.updateComment(state.statusCommentId, body);
    } else {
      const c = await github.createComment(state.number, body);
      state.statusCommentId = c.id;
    }
    state.lastStatusKey = key;
  }
  await saveState(cfg, state);
}

async function getRelease(ctx) {
  if (!ctx.release) ctx.release = await ctx.github.getOrCreateRelease(ctx.state.number);
  return ctx.release;
}

/**
 * Read comments newer than the last handled one and apply commands from allowed users.
 * @returns {Promise<boolean>} true when the job was cancelled
 */

/** Remove a dropped picture for one scene so a folder provider asks for a fresh one after /regenerate. */
async function clearInboxImage(cfg, number, n) {
  const inbox = join(jobDir(cfg, number), 'inbox');
  const stem = `scene-${String(n).padStart(2, '0')}`;
  for (const ext of ['png', 'jpg', 'jpeg', 'webp']) await rm(join(inbox, `${stem}.${ext}`), { force: true });
}

async function handleCommands(ctx) {
  const { state, github, cfg, log } = ctx;
  const allowed = allowedSet(cfg);
  const comments = await github.listComments(state.number);
  if (!state.statusCommentId) {
    // State was lost (or never saved): reuse an existing status comment instead of adding a second one.
    const old = comments.find((c) => allowed.has(login(c)) && parseStatusBody(c.body));
    if (old) state.statusCommentId = old.id;
  }
  const fresh = comments.filter((c) => c.id > state.lastCommandId).sort((a, b) => a.id - b.id);
  for (const c of fresh) {
    state.lastCommandId = c.id;
    if (!allowed.has(login(c))) continue;
    const cmd = parseCommand(c.body);
    if (!cmd) continue;
    log(`job #${state.number}: command /${cmd.type}${cmd.type === 'regenerate' ? ' ' + cmd.n : ''} from ${login(c)}`);
    if (cmd.type === 'cancel') {
      await setStatus(ctx, 'failed', state.progress, 'Cancelled.', 'cancelled');
      state.phase = 'cancelled';
      await saveState(cfg, state);
      await github.closeIssue(state.number);
      return true;
    }
    if (cmd.type === 'retry') {
      if (state.stage === 'failed') {
        state.error = null;
        state.stage = 'retry'; // internal marker: the next status write refreshes the label
      }
    } else if (cmd.type === 'approve') {
      if (state.stage === 'awaiting-approval') state.approved = true;
    } else if (cmd.type === 'regenerate') {
      const scene = state.scenes.find((s) => s.n === cmd.n);
      if (state.stage === 'awaiting-approval' && scene) {
        if (scene.imagePath) await rm(scene.imagePath, { force: true });
        await clearInboxImage(cfg, state.number, scene.n);
        scene.imagePath = null;
        scene.imageUrl = null;
        state.approved = false;
        state.phase = 'scripting';
      }
    }
  }
  await saveState(cfg, state);
  return false;
}

/** Script plus every scene image. @returns {Promise<boolean>} true when the phase is complete */
async function runScripting(ctx) {
  const { state, cfg, media, github, log, dir } = ctx;
  // After the storyboard has been shown once, image work is a /regenerate: stay in awaiting-approval.
  const stage = state.storyboardShown ? 'awaiting-approval' : 'scripting';
  const total = () => (state.script ? state.script.scenes.length : 1);
  const done = () => state.scenes.filter((s) => s.imageUrl).length;
  const progress = () => (state.storyboardShown ? 0.5 : state.script ? 0.1 + 0.4 * (done() / total()) : 0);

  if (!state.request) state.request = parseIssueBody(ctx.issue.body);
  if (!PENDING.has(state.stage)) {
    await setStatus(ctx, stage, progress(), state.script ? 'Drawing the scenes.' : 'Writing the story.');
  }
  if (!state.script) {
    const script = await media.generateScript(state.request, cfg);
    if (!script || !Array.isArray(script.scenes) || script.scenes.length === 0) {
      throw new Error('The script provider returned no scenes.');
    }
    state.script = script;
    state.scenes = script.scenes.map((s) => newScene(s.n));
    await setStatus(ctx, stage, progress(), `Story written: ${script.scenes.length} scenes. Drawing the scenes.`);
  }
  const first = state.scenes[0];
  for (const scene of state.script.scenes) {
    const st = state.scenes.find((s) => s.n === scene.n);
    if (st.imageUrl && st.imagePath) continue;
    if (ctx.shouldStop()) return false;
    if (!st.imagePath || !existsSync(st.imagePath)) {
      const refPaths = st !== first && first.imagePath ? [first.imagePath] : [];
      const res = await media.generateImage({
        scene, script: state.script, outPath: join(dir, `scene-${pad(scene.n)}.jpg`), refPaths, jobDir: dir,
      }, cfg);
      if (res.status === 'pending') {
        log(`job #${state.number}: scene ${scene.n} image pending (${res.kind})`);
        await setStatus(ctx, PENDING.has(res.kind) ? res.kind : 'needs-attention', progress(), res.message || 'Waiting.');
        return false;
      }
      st.imagePath = res.path;
      await saveState(cfg, state);
    }
    const asset = await github.uploadAsset(await getRelease(ctx), `scene-${pad(scene.n)}.jpg`, st.imagePath, 'image/jpeg');
    st.imageUrl = asset.url;
    await setStatus(ctx, stage, progress(), `Drew scene ${done()} of ${total()}.`);
  }
  state.phase = 'approval';
  await saveState(cfg, state);
  return true;
}

/** Narration, clips, assembly, upload. @returns {Promise<boolean>} true when the job is done */
async function runRendering(ctx) {
  const { state, cfg, media, github, log, dir } = ctx;
  const scenes = state.script.scenes;
  const total = scenes.length;
  const count = (f) => state.scenes.filter(f).length;
  if (!PENDING.has(state.stage)) {
    await setStatus(ctx, 'rendering', Math.max(0.5, Math.min(state.progress, 0.95)), 'Rendering the video.');
  }
  for (const scene of scenes) {
    const st = state.scenes.find((s) => s.n === scene.n);
    if (st.audioPath) continue;
    if (ctx.shouldStop()) return false;
    const res = await media.generateNarration({ text: scene.narration, outPath: join(dir, `scene-${pad(scene.n)}.wav`) }, cfg);
    st.audioPath = res.path;
    st.durationSec = res.durationSec;
    await setStatus(ctx, 'rendering', 0.5 + 0.2 * (count((s) => s.audioPath) / total), `Recorded narration ${count((s) => s.audioPath)} of ${total}.`);
  }
  for (const scene of scenes) {
    const st = state.scenes.find((s) => s.n === scene.n);
    if (st.clipStatus) continue;
    if (ctx.shouldStop()) return false;
    const res = await media.generateClip({
      scene, script: state.script, imagePath: st.imagePath, outPath: join(dir, `scene-${pad(scene.n)}.mp4`), jobDir: dir,
    }, cfg);
    const p = 0.7 + 0.15 * (count((s) => s.clipStatus) / total);
    if (res.status === 'pending') {
      log(`job #${state.number}: scene ${scene.n} clip pending (${res.kind})`);
      await setStatus(ctx, PENDING.has(res.kind) ? res.kind : 'needs-attention', p, res.message || 'Waiting.');
      return false;
    }
    if (res.status === 'done') {
      st.clipPath = res.path;
      st.clipStatus = 'done';
    } else {
      st.clipStatus = 'skipped';
    }
    await saveState(cfg, state);
  }
  if (ctx.shouldStop()) return false;
  if (!state.videoPath || !existsSync(state.videoPath)) {
    await setStatus(ctx, 'rendering', 0.85, 'Assembling the video.');
    const res = await media.assemble({
      script: state.script,
      scenes: scenes.map((scene) => {
        const st = state.scenes.find((s) => s.n === scene.n);
        return {
          n: scene.n, narration: scene.narration, imagePath: st.imagePath, audioPath: st.audioPath,
          durationSec: st.durationSec, clipPath: st.clipPath || null,
        };
      }),
      outPath: join(dir, `storyreel-${state.number}.mp4`),
    }, cfg);
    state.videoPath = res.path;
    state.durationSec = res.durationSec;
    await saveState(cfg, state);
  }
  await setStatus(ctx, 'rendering', 0.95, 'Uploading the video.');
  const asset = await github.uploadAsset(await getRelease(ctx), `storyreel-${state.number}.mp4`, state.videoPath, 'video/mp4');
  state.videoUrl = asset.url;
  state.phase = 'done';
  await setStatus(ctx, 'done', 1, 'Your video is ready.');
  await github.closeIssue(state.number);
  return true;
}

/**
 * Advance one job as far as it can go right now.
 * @param {{ number: number, body: string, user: { login: string } }} issue
 * @param {{ cfg: any, github: any, media: any, log?: (msg: string) => void, shouldStop?: () => boolean }} deps
 * @returns {Promise<{ skipped?: string, stage?: string }>}
 */
export async function processJob(issue, deps) {
  const { cfg, github, media } = deps;
  const log = deps.log || (() => {});
  const allowed = allowedSet(cfg);
  if (allowed.size === 0) {
    log('WARNING: STORYREEL_ALLOWED_USERS is empty, so no job will be processed. Set it to the GitHub logins allowed to queue jobs.');
    return { skipped: 'no-allowed-users' };
  }
  if (!allowed.has(login(issue))) {
    log(`job #${issue.number}: ignored, author "${login(issue)}" is not an allowed user`);
    return { skipped: 'not-allowed' };
  }

  const dir = jobDir(cfg, issue.number);
  await mkdir(dir, { recursive: true });
  const state = (await loadState(cfg, issue.number)) || newState(issue.number);
  const ctx = {
    issue, state, cfg, github, media, log, dir, release: null,
    shouldStop: deps.shouldStop || (() => false),
  };

  try {
    if (state.phase === 'done' || state.phase === 'cancelled') {
      await github.closeIssue(state.number); // finished earlier but the close did not go through
      return { stage: state.stage };
    }
    if (await handleCommands(ctx)) return { stage: state.stage };
    if (state.stage === 'failed') return { stage: 'failed' }; // waits for /retry

    if (state.phase === 'scripting') {
      if (!(await runScripting(ctx))) return { stage: state.stage };
    }
    if (state.phase === 'approval') {
      if (!cfg.autoApprove && !state.approved) {
        state.storyboardShown = true;
        await setStatus(ctx, 'awaiting-approval', 0.5,
          'Storyboard ready. Comment /approve to render, or /regenerate <n> to redo a scene.');
        return { stage: state.stage };
      }
      state.phase = 'rendering';
      await saveState(cfg, state);
    }
    if (state.phase === 'rendering') await runRendering(ctx);
    return { stage: state.stage };
  } catch (err) {
    await saveState(cfg, state).catch(() => {});
    if (isRateLimitError(err)) throw err; // not the job's fault: the loop backs off and tries again
    const msg = shortError(err, cfg);
    log(`job #${issue.number}: failed: ${msg}`);
    await setStatus(ctx, 'failed', state.progress, 'Something went wrong. Comment /retry to try again.', msg);
    return { stage: 'failed' };
  }
}
