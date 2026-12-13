// Media interface (see CONTRACT.md). Every function is async and takes cfg last.
import { mockScript, geminiScript } from './script.js';
import { mockImage, geminiImage, folderImage } from './image.js';
import { mockNarration, sayNarration, commandNarration, voicestudioNarration, kokoroNarration } from './narration.js';
import { folderClip, geminiClip } from './clip.js';
import { assemble as assembleVideo } from './assemble.js';

function pick(kind, name, table) {
  const fn = table[name];
  if (!fn) throw new Error(`Unknown ${kind} provider "${name}" (expected ${Object.keys(table).join(' | ')})`);
  return fn;
}

export async function generateScript(input, cfg) {
  return pick('script', cfg.scriptProvider, { mock: async (i) => mockScript(i), gemini: geminiScript })(input, cfg);
}

export async function generateImage(input, cfg) {
  return pick('image', cfg.imageProvider, { mock: mockImage, gemini: geminiImage, folder: folderImage })(input, cfg);
}

export async function generateNarration(input, cfg) {
  return pick('tts', cfg.ttsProvider, { mock: mockNarration, say: sayNarration, command: commandNarration, voicestudio: voicestudioNarration, kokoro: kokoroNarration })(input, cfg);
}

export async function generateClip(input, cfg) {
  return pick('clip', cfg.clipProvider, { none: async () => ({ status: 'skipped' }), folder: folderClip, gemini: geminiClip })(input, cfg);
}

export async function assemble(input, cfg) {
  return assembleVideo(input, cfg);
}
