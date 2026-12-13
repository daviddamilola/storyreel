// Clip providers: none, folder (a person or script drops the clip in), gemini (video API). Both spend from a per-day budget.
import { mkdir, writeFile, readFile, rename, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join, basename } from 'node:path';
import { ffmpeg, pad2, COVER_1080 } from './ffmpeg.js';
import { findInbox } from './image.js';

function localDay(d = new Date()) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

async function readBudget(file) {
  try {
    const j = JSON.parse(await readFile(file, 'utf8'));
    if (j && j.date === localDay() && Number.isFinite(j.count)) return { date: j.date, count: j.count };
  } catch { /* missing or unreadable: start a fresh day */ }
  return { date: localDay(), count: 0 };
}

async function writeBudget(file, b) {
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(b) + '\n', 'utf8');
  await rename(tmp, file);
}

export async function folderClip({ scene, script, imagePath, outPath, jobDir }, cfg) {
  if (!scene?.motion) return { status: 'skipped' };
  if (!jobDir) throw new Error('folder clip provider needs jobDir');
  const inbox = join(jobDir, 'inbox');
  await mkdir(inbox, { recursive: true });
  const nn = pad2(scene.n);
  const found = await findInbox(inbox, scene.n, ['mp4', 'mov', 'webm']);
  if (found) {
    await mkdir(dirname(outPath), { recursive: true });
    try {
      await ffmpeg(cfg, ['-i', found, '-map', '0:v:0', '-an', '-vf', `${COVER_1080},fps=30,format=yuv420p`,
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-movflags', '+faststart', '-f', 'mp4', outPath]);
    } catch {
      return { status: 'pending', kind: 'needs-attention', message: `Could not read ${basename(found)} as a video (still copying, or damaged?). Replace it in ${inbox}.` };
    }
    return { status: 'done', path: outPath };
  }
  const promptPath = join(inbox, `scene-${nn}.clip.prompt.txt`);
  const waiting = {
    status: 'pending',
    kind: 'needs-attention',
    message: `Waiting for a video clip for scene ${scene.n}: make it from ${promptPath} and save it as scene-${nn}.mp4 (or mov/webm) in ${inbox}.`,
  };
  if (existsSync(promptPath)) return waiting; // already requested and counted
  const budgetFile = join(cfg.workDir, 'clip-budget.json');
  const budget = await readBudget(budgetFile);
  const limit = Number.isFinite(cfg.clipDailyBudget) ? cfg.clipDailyBudget : 5;
  if (budget.count >= limit) {
    return { status: 'pending', kind: 'waiting-credits', message: `Daily clip budget used up (${budget.count} of ${limit} today); scene ${scene.n} will be requested tomorrow.` };
  }
  const text = [
    `Short video clip (about 5 to 8 seconds, 16:9, no text, no sound needed) for scene ${scene.n}.`,
    `Style guide: ${script?.styleGuide || ''}`,
    ...(script?.characters || []).map((c) => `- ${c.name}: ${c.description}`),
    `Scene: ${scene.imagePrompt || scene.narration}`,
    `Narration (for mood only): ${scene.narration}`,
    imagePath ? `Start from this still picture if the tool accepts one: ${imagePath}` : '',
    'Gentle movement only; nothing frightening or violent.',
    `Save the result as scene-${nn}.mp4 (or .mov/.webm) in this folder.`,
  ].filter(Boolean).join('\n');
  await writeFile(promptPath, text + '\n', 'utf8');
  await writeBudget(budgetFile, { date: budget.date, count: budget.count + 1 });
  return waiting;
}

/** What to ask the video model for: gentle motion that starts from the scene's still. */
export function clipPromptText(scene, script) {
  return [
    'Animate this image into one short video clip of about 8 seconds, using the image exactly as the first frame.',
    `Scene: ${scene.imagePrompt || scene.narration}`,
    `What is happening (for the motion, not to be spoken): ${scene.narration}`,
    `Keep this art style unchanged: ${script?.styleGuide || 'the style of the image'}`,
    'Slow, steady camera. No text, no captions, no speech or dialogue, no blood or gore.',
  ].join('\n');
}

/** Find the generated video in an Interactions API response: inline base64 or a hosted file URI. */
export function findVideoOutput(json) {
  const seen = new Set();
  const walk = (v) => {
    if (!v || typeof v !== 'object' || seen.has(v)) return null;
    seen.add(v);
    if (Array.isArray(v)) { for (const x of v) { const r = walk(x); if (r) return r; } return null; }
    const mime = String(v.mime_type || v.mimeType || '');
    if (v.type === 'video' || mime.startsWith('video/')) {
      if (typeof v.data === 'string' && v.data.length > 100) return { data: v.data };
      const uri = v.uri || v.file_uri || v.fileUri;
      if (typeof uri === 'string' && uri) return { uri };
    }
    for (const k of Object.keys(v)) { const r = walk(v[k]); if (r) return r; }
    return null;
  };
  return walk(json);
}

/** Image-to-video through the Gemini API (Omni Flash). Paid per second of video; there is no free tier. */
export async function geminiClip({ scene, script, imagePath, outPath }, cfg) {
  if (!scene?.motion) return { status: 'skipped' };
  if (!cfg.geminiApiKey) throw new Error('GEMINI_API_KEY is not set (needed for the gemini clip provider)');
  if (!imagePath || !existsSync(imagePath)) throw new Error(`gemini clip provider needs the scene picture (missing: ${imagePath})`);
  const budgetFile = join(cfg.workDir, 'clip-budget.json');
  const budget = await readBudget(budgetFile);
  const limit = Number.isFinite(cfg.clipDailyBudget) ? cfg.clipDailyBudget : 5;
  if (budget.count >= limit) {
    return { status: 'pending', kind: 'waiting-credits', message: `Daily clip budget used up (${budget.count} of ${limit} today); scene ${scene.n} will be made tomorrow. Raise STORYREEL_CLIP_DAILY_BUDGET to allow more.` };
  }
  const base = String(cfg.geminiBaseUrl || 'https://generativelanguage.googleapis.com').replace(/\/+$/, '');
  const headers = { 'content-type': 'application/json', 'x-goog-api-key': cfg.geminiApiKey };
  const body = {
    model: cfg.geminiVideoModel || 'gemini-omni-1.1-flash',
    input: [
      { type: 'image', data: (await readFile(imagePath)).toString('base64'), mime_type: 'image/jpeg' },
      { type: 'text', text: clipPromptText(scene, script) },
    ],
    generation_config: { video_config: { task: 'image_to_video' } },
    response_format: { type: 'video', aspect_ratio: '16:9', resolution: cfg.geminiVideoResolution || '720p' },
    store: false, stream: false, background: false,
  };
  // Count the request before sending: a call that fails after the model ran may still be billed.
  await writeBudget(budgetFile, { date: budget.date, count: budget.count + 1 });
  let res;
  try {
    res = await fetch(`${base}/v1beta/interactions`, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(900_000) });
  } catch (err) {
    throw new Error(`Gemini video request failed: ${/** @type {Error} */ (err).message}`);
  }
  const text = await res.text();
  if (!res.ok) throw new Error(`Gemini video request failed: HTTP ${res.status} ${text.replace(/\s+/g, ' ').trim().slice(0, 300)}`);
  let json;
  try { json = JSON.parse(text); } catch { throw new Error(`Gemini video response was not JSON: ${text.slice(0, 200)}`); }
  const found = findVideoOutput(json);
  if (!found) throw new Error(`Gemini returned no video for scene ${scene.n} (${String(json?.status || json?.error?.message || 'no video in the response').slice(0, 200)})`);
  let bytes;
  if (found.data) bytes = Buffer.from(found.data, 'base64');
  else {
    // Hosted file: wait until it is ready, then download it with the same key.
    const id = (found.uri.match(/files\/([^/:?]+)/) || [])[1];
    if (!id) throw new Error(`Gemini returned a video link this worker cannot read: ${found.uri.slice(0, 120)}`);
    for (let i = 0; i < 60; i++) {
      const meta = await fetch(`${base}/v1beta/files/${id}`, { headers }).then((r) => r.json()).catch(() => ({}));
      const state = String(meta?.state || meta?.file?.state || 'ACTIVE');
      if (state === 'FAILED') throw new Error(`Gemini could not prepare the video file for scene ${scene.n}`);
      if (state === 'ACTIVE') break;
      await new Promise((r) => setTimeout(r, 5000));
    }
    const dl = await fetch(`${base}/v1beta/files/${id}:download?alt=media`, { headers });
    if (!dl.ok) throw new Error(`Gemini video download failed: HTTP ${dl.status}`);
    bytes = Buffer.from(await dl.arrayBuffer());
  }
  if (bytes.length < 1000) throw new Error(`Gemini returned an empty video for scene ${scene.n}`);
  await mkdir(dirname(outPath), { recursive: true });
  const raw = `${outPath}.raw.mp4`;
  await writeFile(raw, bytes);
  try {
    await ffmpeg(cfg, ['-i', raw, '-map', '0:v:0', '-an', '-vf', `${COVER_1080},fps=30,format=yuv420p`,
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-movflags', '+faststart', '-f', 'mp4', outPath]);
  } finally { await rm(raw, { force: true }); }
  return { status: 'done', path: outPath };
}
