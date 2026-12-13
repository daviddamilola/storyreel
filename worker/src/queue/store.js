// Per-job state at <cfg.workDir>/job-<n>/state.json, written atomically.
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * @typedef {{ n: number, imagePath: string|null, imageUrl: string|null, audioPath: string|null,
 *             durationSec: number|null, clipPath: string|null, clipStatus: 'done'|'skipped'|null }} SceneState
 * @typedef {object} JobState
 * @property {number} number
 * @property {string} stage            last status stage written to GitHub (or 'retry' after /retry)
 * @property {'scripting'|'approval'|'rendering'|'done'|'cancelled'} phase  where work resumes
 * @property {number} progress
 * @property {{topic:string,age:string,style:string,length:string,notes:string}|null} request
 * @property {any|null} script
 * @property {SceneState[]} scenes
 * @property {number|null} statusCommentId
 * @property {number} lastCommandId    id of the last comment already looked at for commands
 * @property {boolean} approved
 * @property {boolean} storyboardShown
 * @property {string|null} error
 * @property {string|null} videoPath
 * @property {string|null} videoUrl
 * @property {number|null} durationSec
 * @property {string|null} lastStatusKey
 */

export function jobDir(cfg, number) {
  return join(cfg.workDir, `job-${number}`);
}

export function statePath(cfg, number) {
  return join(jobDir(cfg, number), 'state.json');
}

/** @returns {JobState} */
export function newState(number) {
  return {
    number,
    stage: 'queued',
    phase: 'scripting',
    progress: 0,
    request: null,
    script: null,
    scenes: [],
    statusCommentId: null,
    lastCommandId: 0,
    approved: false,
    storyboardShown: false,
    error: null,
    videoPath: null,
    videoUrl: null,
    durationSec: null,
    lastStatusKey: null,
  };
}

/** @returns {SceneState} */
export function newScene(n) {
  return { n, imagePath: null, imageUrl: null, audioPath: null, durationSec: null, clipPath: null, clipStatus: null };
}

/** @returns {Promise<JobState|null>} null when there is no saved state */
export async function loadState(cfg, number) {
  let text;
  try {
    text = await readFile(statePath(cfg, number), 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  return { ...newState(number), ...JSON.parse(text) };
}

export async function saveState(cfg, state) {
  const dir = jobDir(cfg, state.number);
  await mkdir(dir, { recursive: true });
  const file = statePath(cfg, state.number);
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(state, null, 2));
  await rename(tmp, file);
}
