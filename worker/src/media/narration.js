// Narration providers: mock (silence), say (macOS), command (owner-supplied template), voicestudio (local API), kokoro (open voice model on the CPU).
import { mkdir, writeFile, stat, rm, mkdtemp } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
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

/** Build the request for VoiceStudio's OpenAI-compatible speech endpoint. */
export function voicestudioRequest(text, cfg) {
  const voice = String(cfg.voicestudioVoice || '').trim();
  if (!voice) throw new Error('STORYREEL_VOICESTUDIO_VOICE is not set (the name or id of your voice profile in VoiceStudio)');
  const base = String(cfg.voicestudioUrl || 'http://localhost:3900').replace(/\/+$/, '');
  const speed = Number(cfg.voicestudioSpeed) > 0 ? Number(cfg.voicestudioSpeed) : 0.95;
  return {
    url: `${base}/v1/audio/speech`,
    body: { model: cfg.voicestudioModel || 'tts-1', voice, input: String(text), response_format: 'wav', speed },
  };
}

/** Narration in a cloned voice from a VoiceStudio app running on this machine. */
export async function voicestudioNarration({ text, outPath }, cfg) {
  const { url, body } = voicestudioRequest(text, cfg);
  await mkdir(dirname(outPath), { recursive: true });
  let res;
  try {
    res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(600_000) });
  } catch (err) {
    throw new Error(`VoiceStudio is not reachable at ${url} (is the app running?): ${/** @type {Error} */ (err).message}`);
  }
  if (!res.ok) {
    const detail = (await res.text().catch(() => '')).replace(/\s+/g, ' ').trim().slice(0, 300);
    throw new Error(`VoiceStudio refused the narration request: HTTP ${res.status} ${detail}`);
  }
  const audio = Buffer.from(await res.arrayBuffer());
  if (audio.length < 1000) throw new Error('VoiceStudio returned no audio');
  return withTemp(async (dir) => {
    const raw = join(dir, 'speech.wav');
    await writeFile(raw, audio);
    await ffmpeg(cfg, ['-i', raw, '-af', 'highpass=f=70,loudnorm=I=-17:TP=-2:LRA=7', ...WAV, outPath]);
    return finish(outPath, cfg);
  });
}

const KOKORO_PY = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'tools', 'kokoro_tts.py');

/** Narration with the open Kokoro model (tools/kokoro_tts.py). Runs on any CPU, x86 or ARM; no account or key. */
export async function kokoroNarration({ text, outPath }, cfg) {
  await mkdir(dirname(outPath), { recursive: true });
  const voice = String(cfg.kokoroVoice || 'bm_george');
  const lang = cfg.kokoroLang || (voice[0] === 'b' ? 'en-gb' : 'en-us'); // voice names start a* (American) or b* (British)
  const speed = Number(cfg.kokoroSpeed) > 0 ? Number(cfg.kokoroSpeed) : 0.93;
  const modelDir = cfg.kokoroModelDir || join(cfg.workDir, 'models', 'kokoro');
  return withTemp(async (dir) => {
    const textFile = join(dir, 'text.txt');
    const raw = join(dir, 'speech.wav');
    await writeFile(textFile, String(text), 'utf8');
    try {
      await run(cfg.python || 'python3', [KOKORO_PY, textFile, raw, voice, String(speed), lang, modelDir]);
    } catch (err) {
      throw new Error(`Kokoro narration failed: ${/** @type {Error} */ (err).message}`);
    }
    await ffmpeg(cfg, ['-i', raw, '-af', 'highpass=f=70,loudnorm=I=-17:TP=-2:LRA=7', ...WAV, outPath]);
    return finish(outPath, cfg);
  });
}
