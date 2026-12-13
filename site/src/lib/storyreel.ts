// Pure helpers for reading and writing StoryReel data on GitHub.
// No DOM or network access here, so everything can be tested with `node --test`.

export const STAGES = [
  'queued',
  'scripting',
  'awaiting-approval',
  'rendering',
  'waiting-credits',
  'needs-attention',
  'done',
  'failed',
] as const;

export type Stage = (typeof STAGES)[number];

export const STATUS_MARKER = '<!-- storyreel:status -->';

export interface RepoConfig {
  owner: string;
  repo: string;
}

export interface JobForm {
  topic: string;
  age: string;
  style: string;
  length: string;
  notes: string;
}

export interface Scene {
  n: number;
  narration: string;
  imageUrl: string | null;
  motion: boolean;
}

export interface StatusJson {
  stage: Stage;
  progress: number | null;
  message: string | null;
  updatedAt: string | null;
  title: string | null;
  storyboard: Scene[];
  videoUrl: string | null;
  durationSec: number | null;
  error: string | null;
}

export interface LabelLike {
  name?: string | null;
}

export interface CommentLike {
  body?: string | null;
  author_association?: string | null;
}

export function isStage(value: unknown): value is Stage {
  return typeof value === 'string' && (STAGES as readonly string[]).includes(value);
}

/** Checks the shape of config.json. Returns null when it is not usable. */
export function parseConfig(value: unknown): RepoConfig | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  const ok = (s: unknown): s is string => typeof s === 'string' && /^[A-Za-z0-9._-]+$/.test(s);
  if (!ok(v.owner) || !ok(v.repo)) return null;
  return { owner: v.owner, repo: v.repo };
}

/** Reads the stage from a job's `status:*` label. Labels may be strings or objects. */
export function stageFromLabels(labels: ReadonlyArray<string | LabelLike> | null | undefined): Stage | null {
  if (!Array.isArray(labels)) return null;
  for (const label of labels) {
    const name = typeof label === 'string' ? label : label?.name;
    if (typeof name !== 'string') continue;
    const lower = name.trim().toLowerCase();
    if (!lower.startsWith('status:')) continue;
    const stage = lower.slice('status:'.length).trim();
    if (isStage(stage)) return stage;
  }
  return null;
}

const STAGE_WORDS: Record<Stage, string> = {
  queued: 'Waiting in line',
  scripting: 'Writing the story and drawing the pictures',
  'awaiting-approval': 'Waiting for approval',
  rendering: 'Making the video',
  'waiting-credits': 'Paused until tomorrow',
  'needs-attention': 'Needs a hand from the owner',
  done: 'Ready to watch',
  failed: 'Did not finish',
};

/** Plain-words name for a stage. */
export function stageWords(stage: Stage | null | undefined): string {
  return stage && isStage(stage) ? STAGE_WORDS[stage] : 'Status not known yet';
}

/** True while the worker may still change the job. */
export function isActiveStage(stage: Stage | null | undefined): boolean {
  return stage !== 'done' && stage !== 'failed';
}

/** Only https links are ever shown or played. */
export function safeHttpsUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!/^https:\/\//i.test(trimmed)) return null;
  try {
    return new URL(trimmed).protocol === 'https:' ? trimmed : null;
  } catch {
    return null;
  }
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function parseStoryboard(value: unknown): Scene[] {
  if (!Array.isArray(value)) return [];
  const scenes: Scene[] = [];
  value.forEach((item, index) => {
    if (!item || typeof item !== 'object') return;
    const s = item as Record<string, unknown>;
    scenes.push({
      n: num(s.n) ?? index + 1,
      narration: typeof s.narration === 'string' ? s.narration : '',
      imageUrl: safeHttpsUrl(s.imageUrl),
      motion: s.motion === true,
    });
  });
  return scenes;
}

/**
 * Parses the worker's status comment. Returns null when the comment is not a
 * status comment, has no json block, the JSON is invalid, or the stage is unknown.
 * Never throws.
 */
export function parseStatusComment(body: unknown): StatusJson | null {
  if (typeof body !== 'string' || !body.includes(STATUS_MARKER)) return null;
  const afterMarker = body.slice(body.indexOf(STATUS_MARKER) + STATUS_MARKER.length);
  const fence = /```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n?[ \t]*```/i.exec(afterMarker);
  if (!fence) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(fence[1]);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (!isStage(r.stage)) return null;
  const progress = num(r.progress);
  return {
    stage: r.stage,
    progress: progress === null ? null : Math.min(1, Math.max(0, progress)),
    message: str(r.message),
    updatedAt: str(r.updatedAt) && !Number.isNaN(Date.parse(r.updatedAt as string)) ? (r.updatedAt as string) : null,
    title: str(r.title),
    storyboard: parseStoryboard(r.storyboard),
    videoUrl: safeHttpsUrl(r.videoUrl),
    durationSec: num(r.durationSec),
    error: str(r.error),
  };
}

const TRUSTED_ASSOCIATIONS = ['OWNER', 'MEMBER', 'COLLABORATOR'];

/**
 * Finds the status among an issue's comments. The repo is public, so anyone can
 * write a comment that looks like a status comment; only comments from people
 * with write access to the repo (owner, member, collaborator) are trusted.
 */
export function findStatus(comments: ReadonlyArray<CommentLike> | null | undefined): StatusJson | null {
  if (!Array.isArray(comments)) return null;
  for (const comment of comments) {
    if (!comment || typeof comment.body !== 'string') continue;
    if (!comment.body.includes(STATUS_MARKER)) continue;
    if (!TRUSTED_ASSOCIATIONS.includes(String(comment.author_association ?? '').toUpperCase())) continue;
    const status = parseStatusComment(comment.body);
    if (status) return status;
  }
  return null;
}

const HEADING_TO_FIELD: Record<string, keyof JobForm> = {
  topic: 'topic',
  'age range': 'age',
  age: 'age',
  style: 'style',
  length: 'length',
  notes: 'notes',
};

/** Parses an issue-form body by its `### Heading` sections. `_No response_` means empty. */
export function parseIssueBody(body: unknown): JobForm {
  const form: JobForm = { topic: '', age: '', style: '', length: '', notes: '' };
  if (typeof body !== 'string') return form;
  let field: keyof JobForm | null = null;
  const buffers: Partial<Record<keyof JobForm, string[]>> = {};
  for (const line of body.split(/\r?\n/)) {
    const heading = /^###\s+(.+?)\s*$/.exec(line);
    if (heading) {
      field = HEADING_TO_FIELD[heading[1].toLowerCase()] ?? null;
      if (field) buffers[field] = [];
      continue;
    }
    if (field) buffers[field]!.push(line);
  }
  for (const key of Object.keys(buffers) as Array<keyof JobForm>) {
    const text = buffers[key]!.join('\n').trim();
    form[key] = text === '_No response_' ? '' : text;
  }
  return form;
}

/** Title used for a new job. */
export function jobTitle(topic: string): string {
  return `Video: ${topic.trim()}`;
}

/** Builds the link that opens GitHub's "new issue" page with the form filled in. */
export function buildPrefillUrl(config: RepoConfig, form: JobForm): string {
  const pairs: Array<[string, string]> = [
    ['template', 'video-job.yml'],
    ['title', jobTitle(form.topic)],
    ['topic', form.topic.trim()],
    ['age', form.age],
    ['style', form.style],
    ['length', form.length],
    ['notes', form.notes.trim()],
  ];
  const query = pairs.map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
  return `https://github.com/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repo)}/issues/new?${query}`;
}

export function issueUrl(config: RepoConfig, number: number): string {
  return `https://github.com/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repo)}/issues/${number}`;
}

/** Strips the "Video: " prefix so lists read as story names. */
export function displayTitle(title: unknown): string {
  if (typeof title !== 'string' || title.trim() === '') return 'Untitled video';
  return title.replace(/^video:\s*/i, '').trim() || 'Untitled video';
}
