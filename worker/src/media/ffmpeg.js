// Small helpers around the ffmpeg / ffprobe binaries. No shell is ever involved here.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';

/**
 * Run a program with an argument array. Rejects with the tail of stderr on a non-zero exit.
 * @param {string} bin
 * @param {string[]} args
 * @param {{cwd?: string, shell?: boolean, tailLines?: number}} [opts]
 * @returns {Promise<{stdout: string, stderr: string}>}
 */
export function run(bin, args, opts = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(bin, args, { cwd: opts.cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      reject(new Error(`could not start ${bin}: ${/** @type {Error} */ (err).message}`));
      return;
    }
    let stdout = '';
    let stderr = '';
    const cap = 64 * 1024;
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-cap); });
    child.on('error', (err) => reject(new Error(`could not start ${bin}: ${err.message}`)));
    child.on('close', (code, signal) => {
      if (code === 0) return resolve({ stdout, stderr });
      const tail = stderr.trim().split(/\r?\n/).slice(-(opts.tailLines || 12)).join('\n');
      reject(new Error(`${bin} exited with ${signal ? 'signal ' + signal : 'code ' + code}:\n${tail}`));
    });
  });
}

/** Run ffmpeg quietly, overwriting outputs. */
export function ffmpeg(cfg, args, opts = {}) {
  return run(cfg.ffmpeg || 'ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...args], opts);
}

/** @returns {Promise<number>} duration in seconds */
export async function probeDuration(path, cfg = {}) {
  const { stdout } = await run(cfg.ffprobe || 'ffprobe', [
    '-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', path,
  ]);
  const d = Number.parseFloat(stdout.trim());
  if (!Number.isFinite(d)) throw new Error(`ffprobe could not read a duration from ${path}`);
  return d;
}

/** @returns {Promise<any>} parsed `ffprobe -show_streams -show_format` JSON */
export async function probe(path, cfg = {}) {
  const { stdout } = await run(cfg.ffprobe || 'ffprobe', [
    '-v', 'error', '-show_streams', '-show_format', '-of', 'json', path,
  ]);
  return JSON.parse(stdout);
}

export const FONT_CANDIDATES = [
  '/System/Library/Fonts/Supplemental/Arial Rounded Bold.ttf',
  '/System/Library/Fonts/Helvetica.ttc',
  '/Library/Fonts/Arial.ttf',
  '/System/Library/Fonts/Supplemental/Arial Bold.ttf',
  '/System/Library/Fonts/Supplemental/Arial.ttf',
  '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
  '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
  '/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf',
  '/usr/share/fonts/truetype/freefont/FreeSansBold.ttf',
  '/usr/share/fonts/TTF/DejaVuSans-Bold.ttf',
];

/** @returns {string|null} cfg.fontFile if it exists, else the first common system font, else null */
export function findFont(cfg = {}) {
  if (cfg.fontFile) {
    if (existsSync(cfg.fontFile)) return cfg.fontFile;
    console.warn(`[media] cfg.fontFile not found: ${cfg.fontFile}; falling back to a system font`);
  }
  return FONT_CANDIDATES.find((p) => existsSync(p)) || null;
}

export const COVER_1080 = 'scale=1920:1080:force_original_aspect_ratio=increase,crop=1920:1080,setsar=1';

/** Convert any image ffmpeg can read into a 1920x1080 JPEG (cover crop). */
export async function toJpeg1080(cfg, inPath, outPath) {
  await ffmpeg(cfg, ['-i', inPath, '-vf', `${COVER_1080},format=yuvj420p`, '-frames:v', '1', '-q:v', '3', '-f', 'image2', '-update', '1', outPath]);
}

export const pad2 = (n) => String(n).padStart(2, '0');
