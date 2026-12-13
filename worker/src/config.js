// Supervisor-owned. Reads configuration from the environment (and worker/.env if present).
import { readFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

function loadDotEnv(file) {
  if (!existsSync(file)) return;
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!m || line.trim().startsWith('#')) continue;
    if (process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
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
    ttsProvider: e.STORYREEL_TTS_PROVIDER || 'mock', // command | say | mock
    clipProvider: e.STORYREEL_CLIP_PROVIDER || 'none', // none | folder
    geminiApiKey: e.GEMINI_API_KEY || '',
    geminiTextModel: e.GEMINI_TEXT_MODEL || 'gemini-2.5-flash',
    geminiImageModel: e.GEMINI_IMAGE_MODEL || 'gemini-2.5-flash-image',
    // TTS command template. Placeholders: {text_file} (UTF-8 text to speak) and {out} (wav path to write).
    ttsCommand: e.STORYREEL_TTS_COMMAND || '',
    sayVoice: e.STORYREEL_SAY_VOICE || '',
    // Daily budget for the clip folder provider (how many clips may be requested per local day).
    clipDailyBudget: Number(e.STORYREEL_CLIP_DAILY_BUDGET || 5),
  };
  return { ...cfg, ...overrides };
}
