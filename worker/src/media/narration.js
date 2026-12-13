// Narration providers: mock (silence), say (macOS), command (owner-supplied template).
import { mkdir, writeFile, stat, rm, mkdtemp } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { run, ffmpeg, probeDuration } from './ffmpeg.js';

const WAV = ['-ar', '48000', '-ac', '1', '-c:a', 'pcm_s16le', '-f', 'wav'];

async function finish(outPath, cfg) {
  return { path: outPath, durationSec: await probeDuration(outPath, cfg) };
}

export function estimateSeconds(text) {
  const words = String(text || '').trim().split(/\s+/).filter(Boolean).length;
  return Math.max(2, Math.round((words / 2.3) * 100) / 100);
}

export async function mockNarration({ text, outPath }, cfg) {
  await mkdir(dirname(outPath), { recursive: true });
  await ffmpeg(cfg, ['-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono', '-t', String(estimateSeconds(text)), ...WAV, outPath]);
  return finish(outPath, cfg);
}

async function withTemp(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'storyreel-tts-'));
  try { return await fn(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

export async function sayNarration({ text, outPath }, cfg) {
  await mkdir(dirname(outPath), { recursive: true });
  return withTemp(async (dir) => {
    const textFile = join(dir, 'text.txt');
    const aiff = join(dir, 'speech.aiff');
    await writeFile(textFile, String(text), 'utf8');
    // -f keeps the narration out of the argument list entirely (text starting with "-" cannot become a flag)
    const args = [...(cfg.sayVoice ? ['-v', cfg.sayVoice] : []), '-f', textFile, '-o', aiff];
    await run('say', args);
    await ffmpeg(cfg, ['-i', aiff, ...WAV, outPath]);
    return finish(outPath, cfg);
  });
}

/** POSIX single-quote a value for sh. */
export function shQuote(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

/** Substitute the two path placeholders (shell-quoted). The narration text never enters the command line. */
export function buildTtsCommand(template, textFile, out) {
  return template.replace(/\{(text_file|out)\}/g, (_, k) => shQuote(k === 'out' ? out : textFile));
}

export async function commandNarration({ text, outPath }, cfg) {
  const tpl = String(cfg.ttsCommand || '').trim();
  if (!tpl) throw new Error('STORYREEL_TTS_COMMAND is not set (needed for the command tts provider)');
  if (!tpl.includes('{out}') || !tpl.includes('{text_file}')) {
    throw new Error('STORYREEL_TTS_COMMAND must contain both {text_file} and {out} placeholders (unquoted; they are quoted for you)');
  }
  await mkdir(dirname(outPath), { recursive: true });
  return withTemp(async (dir) => {
    const textFile = join(dir, 'text.txt');
    const raw = join(dir, 'speech.wav');
    await writeFile(textFile, String(text), 'utf8');
    // The template is the owner's own configuration, so it runs through sh by design.
    await run('/bin/sh', ['-c', buildTtsCommand(tpl, textFile, raw)]);
    const s = await stat(raw).catch(() => null);
    if (!s || s.size === 0) throw new Error('TTS command finished but did not write any audio to {out}');
    await ffmpeg(cfg, ['-i', raw, ...WAV, outPath]);
    return finish(outPath, cfg);
  });
}
