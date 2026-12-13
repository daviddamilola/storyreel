// Image providers: mock, gemini, folder.
import { mkdir, writeFile, readFile, readdir, stat, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join, basename, resolve, extname } from 'node:path';
import { ffmpeg, findFont, toJpeg1080, pad2 } from './ffmpeg.js';
import { geminiGenerate } from './script.js';

const PALETTE = ['F9D5A7', 'BFE3D0', 'C9D8F5', 'F6C6CE', 'E3D4F4', 'FCE9A9', 'BEE5EC', 'F4CDB0'];

export function imagePromptText(scene, script) {
  const chars = (script?.characters || []).map((c) => `- ${c.name}: ${c.description}`).join('\n');
  return [
    `Style guide: ${script?.styleGuide || 'soft, friendly picture-book illustration'}`,
    chars ? `Characters (keep them looking exactly like this in every picture):\n${chars}` : '',
    `Scene ${scene.n}: ${scene.imagePrompt || scene.narration}`,
    'Format: 16:9, no text in the image.',
  ].filter(Boolean).join('\n\n');
}

export async function mockImage({ scene, outPath }, cfg) {
  const out = resolve(outPath);
  await mkdir(dirname(out), { recursive: true });
  const n = Number(scene?.n) || 1;
  const src = `color=c=0x${PALETTE[(n - 1) % PALETTE.length]}:s=1920x1080`;
  const tail = ['-frames:v', '1', '-q:v', '3', '-f', 'image2', '-update', '1', out];
  const font = findFont(cfg);
  if (font) {
    try {
      // cwd = font folder so the filter only sees a bare file name (no path escaping needed)
      const name = basename(font).replace(/[\\':]/g, '');
      if (name === basename(font)) {
        const vf = `drawtext=fontfile='${name}':text='${n}':fontsize=420:fontcolor=white@0.9:x=(w-text_w)/2:y=(h-text_h)/2`;
        await ffmpeg(cfg, ['-f', 'lavfi', '-i', src, '-vf', vf, ...tail], { cwd: dirname(font) });
        return { status: 'done', path: outPath };
      }
    } catch { /* fall through to a plain colour */ }
  }
  await ffmpeg(cfg, ['-f', 'lavfi', '-i', src, ...tail]);
  return { status: 'done', path: outPath };
}

const MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' };
const EXT_FOR = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp' };

export async function geminiImage({ scene, script, outPath, refPaths }, cfg) {
  if (!cfg.geminiApiKey) throw new Error('GEMINI_API_KEY is not set (needed for the gemini image provider)');
  /** @type {any[]} */
  const parts = [{ text: imagePromptText(scene, script) }];
  for (const p of refPaths || []) {
    if (!p || !existsSync(p)) continue;
    const mimeType = MIME[extname(p).toLowerCase()] || 'image/jpeg';
    parts.push({ inlineData: { mimeType, data: (await readFile(p)).toString('base64') } });
  }
  const json = await geminiGenerate(cfg.geminiImageModel, {
    contents: [{ role: 'user', parts }],
    generationConfig: { responseModalities: ['TEXT', 'IMAGE'] },
  }, cfg, 'image');
  const outParts = (json?.candidates || []).flatMap((c) => c?.content?.parts || []);
  const img = outParts.map((p) => p?.inlineData || p?.inline_data).find((d) => d?.data);
  if (!img) {
    const why = json?.promptFeedback?.blockReason || json?.candidates?.[0]?.finishReason || 'no image part';
    const said = outParts.map((p) => p?.text || '').join(' ').replace(/\s+/g, ' ').trim().slice(0, 200);
    throw new Error(`Gemini returned no image for scene ${scene.n} (${why})${said ? ': ' + said : ''}`);
  }
  await mkdir(dirname(outPath), { recursive: true });
  const mt = img.mimeType || img.mime_type || 'image/png';
  const rawPath = `${outPath}.raw${EXT_FOR[mt] || '.png'}`;
  await writeFile(rawPath, Buffer.from(img.data, 'base64'));
  try {
    await toJpeg1080(cfg, rawPath, outPath);
  } finally {
    await rm(rawPath, { force: true });
  }
  return { status: 'done', path: outPath };
}

/** Find `<inbox>/scene-NN.<ext>` (case-insensitive extension) that is non-empty. */
export async function findInbox(inbox, n, exts) {
  let names;
  try { names = await readdir(inbox); } catch { return null; }
  const want = `scene-${pad2(n)}.`;
  for (const ext of exts) {
    const hit = names.find((f) => f.toLowerCase() === want + ext);
    if (hit) {
      const p = join(inbox, hit);
      const s = await stat(p).catch(() => null);
      if (s && s.isFile() && s.size > 0) return p;
    }
  }
  return null;
}

export async function folderImage({ scene, script, outPath, jobDir }, cfg) {
  if (!jobDir) throw new Error('folder image provider needs jobDir');
  const inbox = join(jobDir, 'inbox');
  await mkdir(inbox, { recursive: true });
  const promptPath = join(inbox, `scene-${pad2(scene.n)}.prompt.txt`);
  const found = await findInbox(inbox, scene.n, ['png', 'jpg', 'jpeg', 'webp']);
  if (found) {
    await mkdir(dirname(outPath), { recursive: true });
    try {
      await toJpeg1080(cfg, found, outPath);
    } catch (err) {
      return { status: 'pending', kind: 'needs-attention', message: `Could not read ${basename(found)} as an image (still copying, or damaged?). Replace it in ${inbox}.` };
    }
    return { status: 'done', path: outPath };
  }
  if (!existsSync(promptPath)) {
    await writeFile(promptPath, imagePromptText(scene, script) + `\n\nSave the picture as scene-${pad2(scene.n)}.png (or .jpg/.jpeg/.webp) in this folder.\n`, 'utf8');
  }
  return {
    status: 'pending',
    kind: 'needs-attention',
    message: `Waiting for a picture for scene ${scene.n}: make it from ${promptPath} and save it as scene-${pad2(scene.n)}.png (or jpg/jpeg/webp) in ${inbox}.`,
  };
}
