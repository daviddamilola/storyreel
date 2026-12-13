// Music: an orchestral score written for the story (tools/score.py) or the owner's own track, mixed under the narration.
import { writeFile, rm, mkdtemp, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { run, ffmpeg, probeDuration } from './ffmpeg.js';

const SCORE_PY = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'tools', 'score.py');
export const MOODS = ['ominous', 'menace', 'fear', 'hopeful', 'tense', 'resolve', 'quiet', 'march', 'rally', 'climax'];
/** Extra seconds added after the last scene when a score is used, so the ending has room. */
export const FINALE_SEC = 5;

/**
 * A mood for every scene. Moods the script supplies are kept; the rest follow a story arc by position:
 * a dark opening, the hero's theme, a quiet breath, a build, and a climax in the last scene.
 * @param {{mood?: string}[]} scenes
 */
export function planMoods(scenes) {
  const n = scenes.length;
  return scenes.map((s, i) => {
    const given = String(s.mood || '').toLowerCase();
    if (i === n - 1) return 'climax';
    if (MOODS.includes(given) && given !== 'climax') return given;
    if (n < 4) return i === 0 ? 'ominous' : 'rally';
    const f = i / (n - 1);
    if (f < 0.08) return 'ominous';
    if (f < 0.2) return 'menace';
    if (f < 0.3) return 'fear';
    if (f < 0.42) return 'hopeful';
    if (f < 0.52) return 'tense';
    if (f < 0.62) return 'resolve';
    if (f < 0.72) return 'quiet';
    if (f < 0.85) return 'march';
    return 'rally';
  });
}

/**
 * Where in the last scene the decisive moment lands, in seconds from the scene start.
 * Uses script.climaxPhrase when it appears in the narration, otherwise about two thirds through.
 */
export function impactOffset(narration, narrationSec, climaxPhrase) {
  const text = String(narration || '');
  const phrase = String(climaxPhrase || '').trim();
  const at = phrase ? text.toLowerCase().indexOf(phrase.toLowerCase()) : -1;
  const frac = at >= 0 && text.length > 0 ? at / text.length : 0.66;
  return Math.max(2.5, Math.min(narrationSec - 1, narrationSec * frac + 0.25));
}

/**
 * @param {{starts: number[], durs: number[], end: number, impact: number|null}} timeline seconds on the final video
 * @returns {Promise<string>} path of a stereo wav covering the whole video
 */
export async function makeMusic({ script, scenes, timeline, dir }, cfg) {
  const provider = cfg.musicProvider || 'none';
  const raw = join(dir, 'music-raw.wav');
  const out = join(dir, 'music.wav');
  if (provider === 'file') {
    const src = String(cfg.musicFile || '');
    if (!src || !(await stat(src).catch(() => null))) throw new Error('STORYREEL_MUSIC_FILE is not set or does not exist (needed for the file music provider)');
    const fadeOut = Math.max(0, timeline.end - 3);
    await ffmpeg(cfg, ['-stream_loop', '-1', '-i', resolve(src), '-t', String(timeline.end + 0.5),
      '-af', `aformat=sample_rates=48000:channel_layouts=stereo,afade=t=in:d=1.5,afade=t=out:st=${fadeOut.toFixed(2)}:d=3`, '-c:a', 'pcm_s16le', out]);
    return out;
  }
  if (provider !== 'score') throw new Error(`Unknown music provider "${provider}" (expected none | score | file)`);
  const moods = planMoods((script?.scenes || scenes).map((s, i) => ({ mood: s.mood ?? script?.scenes?.[i]?.mood })));
  const plan = {
    scenes: timeline.starts.map((start, i) => ({ start, dur: timeline.durs[i], mood: moods[i] })),
    end: timeline.end, impact: timeline.impact, soundfont: cfg.soundfont || '',
  };
  const planFile = join(dir, 'score-plan.json');
  await writeFile(planFile, JSON.stringify(plan), 'utf8');
  try {
    await run(cfg.python || 'python3', [SCORE_PY, planFile, raw]);
  } catch (err) {
    throw new Error(`The score could not be made (music provider "score" needs Python with numpy and tinysoundfont; see the README): ${/** @type {Error} */ (err).message}`);
  }
  // A little hall reverb takes the dry edge off the sampled instruments.
  await ffmpeg(cfg, ['-i', raw, '-af',
    'aecho=0.85:0.7:53|97|151|233|349:0.42|0.34|0.26|0.18|0.12,highpass=f=28,lowpass=f=11000,alimiter=limit=0.95,aformat=sample_rates=48000:channel_layouts=stereo',
    '-c:a', 'pcm_s16le', out]);
  return out;
}

/** Mix music under the narration already in the video. The music dips while the narrator speaks. Video is not re-encoded. */
export async function mixMusic({ videoPath, musicPath, outPath }, cfg) {
  const vol = Number(cfg.musicVolume) > 0 ? Number(cfg.musicVolume) : 1;
  const graph = [
    '[0:a]aformat=sample_rates=48000:channel_layouts=stereo,asplit=2[v1][v2]',
    `[1:a]aformat=sample_rates=48000:channel_layouts=stereo,volume=${(2.4 * vol).toFixed(3)}[m0]`,
    '[m0][v1]sidechaincompress=threshold=0.03:ratio=3:attack=40:release=700:makeup=1[md]',
    '[v2]volume=1.6[vv]',
    '[vv][md]amix=inputs=2:normalize=0:duration=first,alimiter=limit=0.9:attack=5:release=80,volume=0.8[a]',
  ].join(';');
  await ffmpeg(cfg, ['-i', resolve(videoPath), '-i', resolve(musicPath), '-filter_complex', graph,
    '-map', '0:v', '-map', '[a]', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-movflags', '+faststart', '-f', 'mp4', resolve(outPath)]);
  return { path: outPath, durationSec: await probeDuration(outPath, cfg) };
}

export async function withMusicDir(base, fn) {
  const dir = await mkdtemp(join(base, '.music-'));
  try { return await fn(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}
