// Pure parsing helpers for the StoryReel queue.

export const STATUS_MARKER = '<!-- storyreel:status -->';
export const MAX_TOPIC = 300;
export const MAX_NOTES = 1000;

const HEADINGS = {
  topic: 'topic',
  'age range': 'age',
  age: 'age',
  style: 'style',
  length: 'length',
  notes: 'notes',
};

const clean = (s) => {
  const t = (s || '').trim();
  return /^_no response_$/i.test(t) ? '' : t;
};

/**
 * Parse an issue-form body by `### Heading`.
 * @param {string} body
 * @returns {{ topic: string, age: string, style: 'picture-book'|'animated', length: 'short'|'medium', notes: string }}
 * @throws {Error} when the topic is empty
 */
export function parseIssueBody(body) {
  /** @type {Record<string, string[]>} */
  const sections = {};
  let current = null;
  for (const line of String(body || '').split(/\r?\n/)) {
    const m = line.match(/^###\s+(.+?)\s*$/);
    const key = m ? HEADINGS[m[1].trim().toLowerCase()] : undefined;
    if (key) {
      current = key;
      if (!sections[key]) sections[key] = [];
    } else if (current) {
      sections[current].push(line);
    }
  }
  const get = (k) => clean((sections[k] || []).join('\n'));
  const topic = get('topic').replace(/\s+/g, ' ').slice(0, MAX_TOPIC).trim();
  if (!topic) throw new Error('The job has no topic. Edit the issue to add one, then comment /retry.');
  const age = get('age').replace(/\s+/g, ' ').slice(0, 20).trim() || '3-7';
  const style = get('style').toLowerCase() === 'animated' ? 'animated' : 'picture-book';
  const length = get('length').toLowerCase() === 'medium' ? 'medium' : 'short';
  const notes = get('notes').slice(0, MAX_NOTES).trim();
  return { topic, age, style, length, notes };
}

/** Build the status comment body exactly as in the contract. */
export function buildStatusBody(status) {
  return `${STATUS_MARKER}\n\`\`\`json\n${JSON.stringify(status, null, 2)}\n\`\`\``;
}

/** @returns {object|null} the StatusJson, or null if the body is not a status comment */
export function parseStatusBody(body) {
  const text = String(body || '').trim();
  if (!text.startsWith(STATUS_MARKER)) return null;
  const m = text.slice(STATUS_MARKER.length).match(/^\s*```json\s*\n([\s\S]*?)\n```\s*$/);
  if (!m) return null;
  try {
    const v = JSON.parse(m[1]);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

/**
 * The whole trimmed comment must be the command (case-insensitive).
 * @returns {{ type: 'approve'|'retry'|'cancel' } | { type: 'regenerate', n: number } | null}
 */
export function parseCommand(body) {
  const text = String(body || '').trim();
  let m = text.match(/^\/(approve|retry|cancel)$/i);
  if (m) return { type: /** @type {any} */ (m[1].toLowerCase()) };
  m = text.match(/^\/regenerate[ \t]+(\d{1,3})$/i);
  if (m) {
    const n = Number(m[1]);
    return n >= 1 ? { type: 'regenerate', n } : null;
  }
  return null;
}
