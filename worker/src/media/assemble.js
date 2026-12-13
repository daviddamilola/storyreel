// Assembly: title card + one segment per scene (still with slow zoom, or clip), captions, concat.
import { mkdir, writeFile, rm, rename, copyFile, mkdtemp } from 'node:fs/promises';
import { dirname, join, resolve, extname } from 'node:path';
import { ffmpeg, findFont, probeDuration, pad2 } from './ffmpeg.js';
import { makeMusic, mixMusic, impactOffset, FINALE_SEC } from './music.js';

const FPS = 30;
const TITLE_SEC = 3;
const TAIL_SEC = 0.6;
const ENC = [
  '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', '-r', String(FPS), '-g', String(FPS * 2),
  '-video_track_timescale', '90000',
  '-c:a', 'aac', '-b:a', '160k', '-ar', '48000', '-ac', '2',
  '-f', 'mp4',
];

/** Greedy word wrap. */
export function wrapText(text, maxChars) {
  const words = String(text || '').replace(/\s+/g, ' ').trim().split(' ').filter(Boolean);
  const lines = [];
  let cur = '';
  for (const w of words) {
    if (cur && (cur + ' ' + w).length > maxChars) { lines.push(cur); cur = w; } else cur = cur ? cur + ' ' + w : w;
  }
  if (cur) lines.push(cur);
  return lines;
}

/** Pick the largest caption size that fits in at most 3 lines. */
export function layoutCaption(text) {
  const options = [{ size: 58, chars: 40 }, { size: 52, chars: 45 }, { size: 46, chars: 51 }, { size: 40, chars: 58 }];
  for (const o of options) {
    const lines = wrapText(text, o.chars);
    if (lines.length <= 3) return { size: o.size, lines };
  }
  // Unusually long narration: smaller type, as many lines as it takes (the box grows upward); never drop words.
  return { size: 36, lines: wrapText(text, 64) };
}

/**
 * Build the caption filter chain. Text goes in via textfile= (bare names, ffmpeg runs with cwd = temp dir),
 * so narration never needs escaping inside the filter graph.
 */
async function captionFilters(dir, tag, text, fontName) {
  if (!fontName) return [];
  const { size, lines } = layoutCaption(text);
  if (!lines.length) return [];
  const lh = Math.round(size * 1.32);
  const padY = 26;
  const boxH = lines.length * lh + padY * 2;
  const boxY = 1080 - 64 - boxH;
  const filters = [`drawbox=x=130:y=${boxY}:w=1660:h=${boxH}:color=black@0.58:t=fill`];
  for (let i = 0; i < lines.length; i++) {
    const f = `${tag}-${i + 1}.txt`;
    await writeFile(join(dir, f), lines[i], 'utf8');
    const y = boxY + padY + i * lh + Math.round((lh - size) / 2);
    filters.push(`drawtext=fontfile=${fontName}:textfile=${f}:fontsize=${size}:fontcolor=white:x=(w-text_w)/2:y=${y}`);
  }
  return filters;
}

async function titleFilters(dir, title, fontName) {
  if (!fontName) return [];
  let size = 104;
  let lines = wrapText(title, 22);
  if (lines.length > 3) { size = 80; lines = wrapText(title, 30).slice(0, 4); }
  const lh = Math.round(size * 1.3);
  const top = Math.round((1080 - lines.length * lh) / 2);
  const filters = [];
  for (let i = 0; i < lines.length; i++) {
    const f = `title-${i + 1}.txt`;
    await writeFile(join(dir, f), lines[i], 'utf8');
    filters.push(`drawtext=fontfile=${fontName}:textfile=${f}:fontsize=${size}:fontcolor=0x4A3B2A:x=(w-text_w)/2:y=${top + i * lh}`);
  }
  return filters;
}

export async function assemble({ script, scenes, outPath }, cfg) {
  if (!Array.isArray(scenes) || scenes.length === 0) throw new Error('assemble needs at least one scene');
  const out = resolve(outPath);
  await mkdir(dirname(out), { recursive: true });
  const dir = await mkdtemp(join(dirname(out), '.assemble-'));
  try {
    const font = findFont(cfg);
    let fontName = '';
    if (font) {
      fontName = `font${(extname(font) || '.ttf').toLowerCase().replace(/[^.a-z0-9]/g, '')}`;
      await copyFile(font, join(dir, fontName));
    } else {
      console.warn('[media] no caption font found (set STORYREEL_FONT_FILE); rendering without captions or title text');
    }
    const segs = [];
    const scored = (cfg.musicProvider || 'none') === 'score';
    const starts = []; const durs = []; let clock = TITLE_SEC; let impact = null;

    // Title card
    const titleSeg = join(dir, 'seg-00.mp4');
    const tf = await titleFilters(dir, script?.title || '', fontName);
    await ffmpeg(cfg, [
      '-f', 'lavfi', '-i', `color=c=0xFBE8C8:s=1920x1080:r=${FPS}`,
      '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo',
      '-vf', [...tf, 'format=yuv420p'].join(','), '-t', String(TITLE_SEC), ...ENC, titleSeg,
    ], { cwd: dir });
    segs.push(titleSeg);

    for (let i = 0; i < scenes.length; i++) {
      const sc = scenes[i];
      const narr = Number(sc.durationSec) > 0 ? Number(sc.durationSec) : await probeDuration(sc.audioPath, cfg);
      const last = i === scenes.length - 1;
      const frames = Math.max(1, Math.round((narr + TAIL_SEC + (last && scored ? FINALE_SEC : 0)) * FPS));
      const dur = (frames / FPS).toFixed(4);
      starts.push(clock); durs.push(narr); clock += frames / FPS;
      if (last && scored) impact = starts[i] + impactOffset(sc.narration, narr, script?.climaxPhrase);
      const caps = await captionFilters(dir, `cap-${pad2(i + 1)}`, sc.narration, fontName);
      const post = [...caps, 'format=yuv420p'].join(',');
      const seg = join(dir, `seg-${pad2(i + 1)}.mp4`);
      /** @type {string[]} */
      let input;
      let chain;
      if (sc.clipPath) {
        // A clip never loops. It plays once, slowed a little when it is short, and then holds its last frame.
        // In the last scene of a scored video it waits on its first frame so the action lands on the climax.
        const clipDur = await probeDuration(sc.clipPath, cfg).catch(() => 0);
        const base = 'scale=1920:1080:force_original_aspect_ratio=increase,crop=1920:1080,setsar=1';
        const total = Number(dur);
        const lead = last && scored && impact !== null ? Math.max(0, Math.min(total - 1, impact - starts[i] - 0.4)) : 0;
        const room = total - lead;
        const slow = clipDur > 0 && clipDur < room && !lead ? Math.max(Number(cfg.clipSlowdown) || 0.7, Math.min(1, clipDur / room)) : 1;
        const hold = Math.ceil(Math.max(0, room - clipDur / slow) + 1);
        input = ['-i', resolve(sc.clipPath)];
        chain = `${base}${slow < 1 ? `,setpts=PTS/${slow.toFixed(4)}` : ''},fps=30,tpad=${lead > 0 ? `start_mode=clone:start_duration=${lead.toFixed(3)}:` : ''}stop_mode=clone:stop_duration=${hold}`;
      } else {
        // Upscale before zoompan so its integer rounding of x/y is sub-pixel at output size (no jitter).
        const zoomIn = i % 2 === 0;
        const z = zoomIn ? `1+0.10*on/${frames}` : `1.10-0.10*on/${frames}`;
        input = ['-i', resolve(sc.imagePath)];
        chain = `scale=3840:2160:force_original_aspect_ratio=increase,crop=3840:2160,` +
          `zoompan=z='${z}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${frames}:s=1920x1080:fps=${FPS},setsar=1`;
      }
      await ffmpeg(cfg, [
        ...input, '-i', resolve(sc.audioPath),
        '-filter_complex', `[0:v]${chain},${post}[v];[1:a]aresample=48000,apad[a]`,
        '-map', '[v]', '-map', '[a]', '-t', dur, ...ENC, seg,
      ], { cwd: dir });
      segs.push(seg);
    }

    const list = join(dir, 'list.txt');
    await writeFile(list, segs.map((s) => `file '${s.replace(/'/g, `'\\''`)}'`).join('\n') + '\n', 'utf8');
    const part = `${out}.part`;
    await ffmpeg(cfg, ['-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', '-movflags', '+faststart', '-f', 'mp4', part]);
    if ((cfg.musicProvider || 'none') !== 'none') {
      const timeline = { starts, durs, end: clock, impact };
      const music = await makeMusic({ script, scenes, timeline, dir }, cfg);
      const mixed = `${out}.mix.part`;
      await mixMusic({ videoPath: part, musicPath: music, outPath: mixed }, cfg);
      await rename(mixed, part);
    }
    await rename(part, out);
    return { path: outPath, durationSec: await probeDuration(out, cfg) };
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(`${out}.part`, { force: true });
    await rm(`${out}.mix.part`, { force: true });
  }
}
