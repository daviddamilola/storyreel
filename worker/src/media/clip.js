// Clip providers: none, folder (with a per-day request budget).
import { mkdir, writeFile, readFile, rename } from 'node:fs/promises';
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
