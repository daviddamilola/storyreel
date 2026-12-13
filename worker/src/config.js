// Supervisor-owned. Reads configuration from the environment (and worker/.env if present).
import { readFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

function loadDotEnv(file) {
  if (!existsSync(file)) return;
  const fromFile = {};
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (line.trim().startsWith('#')) continue;
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/);
    if (!m) continue;
    let value = m[2].trim();
    const q = value.match(/^(['"])(.*)\1\s*(?:#.*)?$/);
    if (q) value = q[2];
    else value = value.replace(/\s+#.*$/, '').trim(); // drop a trailing "# comment"
    // A later line wins over an earlier one, so a blank placeholder never hides a real value.
    if (value !== '' || fromFile[m[1]] === undefined) fromFile[m[1]] = value;
  }
  for (const [k, v] of Object.entries(fromFile)) {
    if (process.env[k] === undefined) process.env[k] = v;
  }
}

/** @param {Record<string, unknown>} [overrides] values that win over the environment (used by tests) */
export function loadConfig(overrides = {}) {
  loadDotEnv(join(here, '..', '.env'));
  const e = process.env;
  const list = (v) => (v || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  const cfg = {
    // GitHub
    owner: e.STORYREEL_OWNER || '',
    repo: e.STORYREEL_REPO || 'storyreel',
    githubToken: e.GITHUB_TOKEN || e.GH_TOKEN || '',
    allowedUsers: list(e.STORYREEL_ALLOWED_USERS),
    pollSeconds: Number(e.STORYREEL_POLL_SECONDS || 60),
    autoApprove: e.STORYREEL_AUTO_APPROVE === '1',
    // Local
    workDir: e.STORYREEL_WORK_DIR || join(homedir(), '.storyreel'),
    ffmpeg: e.FFMPEG_PATH || 'ffmpeg',
    ffprobe: e.FFPROBE_PATH || 'ffprobe',
    fontFile: e.STORYREEL_FONT_FILE || '', // optional .ttf/.otf for captions; media picks a system font when empty
    // Providers
    scriptProvider: e.STORYREEL_SCRIPT_PROVIDER || 'mock', // gemini | mock
    imageProvider: e.STORYREEL_IMAGE_PROVIDER || 'mock', // gemini | folder | mock
    ttsProvider: e.STORYREEL_TTS_PROVIDER || 'mock', // kokoro | voicestudio | command | say | mock
    clipProvider: e.STORYREEL_CLIP_PROVIDER || 'none', // none | folder | gemini
    geminiApiKey: e.GEMINI_API_KEY || '',
    geminiTextModel: e.GEMINI_TEXT_MODEL || 'gemini-2.5-flash',
    geminiImageModel: e.GEMINI_IMAGE_MODEL || 'gemini-2.5-flash-image',
    geminiVideoModel: e.GEMINI_VIDEO_MODEL || 'gemini-omni-1.1-flash', // image-to-video, paid per second
    geminiVideoResolution: e.GEMINI_VIDEO_RESOLUTION || '720p', // 360p | 720p | 1080p
    geminiBaseUrl: e.GEMINI_BASE_URL || 'https://generativelanguage.googleapis.com',
    // TTS command template. Placeholders: {text_file} (UTF-8 text to speak) and {out} (wav path to write).
    ttsCommand: e.STORYREEL_TTS_COMMAND || '',
    sayVoice: e.STORYREEL_SAY_VOICE || '',
    // Kokoro: an open voice model that runs on the CPU (needs: pip install kokoro-onnx soundfile).
    kokoroVoice: e.STORYREEL_KOKORO_VOICE || 'bm_george', // British male storyteller; a* voices are American, b* British
    kokoroSpeed: Number(e.STORYREEL_KOKORO_SPEED || 0.93),
    kokoroLang: e.STORYREEL_KOKORO_LANG || '',
    kokoroModelDir: e.STORYREEL_KOKORO_MODEL_DIR || '', // default: <work dir>/models/kokoro
    // VoiceStudio (https://github.com/daviddamilola/VoiceStudio) running on this machine: narration in a cloned voice.
    voicestudioUrl: e.STORYREEL_VOICESTUDIO_URL || 'http://localhost:3900',
    voicestudioVoice: e.STORYREEL_VOICESTUDIO_VOICE || '', // voice profile name or id
    voicestudioSpeed: Number(e.STORYREEL_VOICESTUDIO_SPEED || 0.95),
    voicestudioModel: e.STORYREEL_VOICESTUDIO_MODEL || 'tts-1',
    // Music under the narration: none | score (orchestral score written for the story) | file (your own track).
    musicProvider: e.STORYREEL_MUSIC_PROVIDER || 'none',
    musicFile: e.STORYREEL_MUSIC_FILE || '',
    musicVolume: Number(e.STORYREEL_MUSIC_VOLUME || 1),
    python: e.STORYREEL_PYTHON || 'python3', // needs numpy and tinysoundfont for the score
    soundfont: e.STORYREEL_SOUNDFONT || '', // a General MIDI .sf2; a small one from pretty_midi is used when empty
    // Short clips play at this speed (0.5 to 1) and then hold their last frame; they never loop.
    clipSlowdown: Number(e.STORYREEL_CLIP_SLOWDOWN || 0.7),
    // Daily budget for the clip folder provider (how many clips may be requested per local day).
    clipDailyBudget: Number(e.STORYREEL_CLIP_DAILY_BUDGET || 5),
  };
  return { ...cfg, ...overrides };
}
