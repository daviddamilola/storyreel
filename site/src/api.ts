import { parseConfig } from './lib/storyreel.ts';
import type { CommentLike, LabelLike, RepoConfig } from './lib/storyreel.ts';

export interface GitHubIssue {
  number: number;
  title: string;
  body: string | null;
  html_url: string;
  created_at: string;
  state: string;
  user: { login: string } | null;
  labels: Array<string | LabelLike>;
  pull_request?: unknown;
}

export type Problem =
  | { kind: 'config' }
  | { kind: 'not-found' }
  | { kind: 'rate-limit'; resetAt: Date | null }
  | { kind: 'network' }
  | { kind: 'other'; status: number };

export class ApiError extends Error {
  problem: Problem;
  constructor(problem: Problem) {
    super(problem.kind);
    this.problem = problem;
  }
}

export function toProblem(error: unknown): Problem {
  return error instanceof ApiError ? error.problem : { kind: 'network' };
}

export async function loadConfig(): Promise<RepoConfig> {
  let data: unknown;
  try {
    const res = await fetch(`${import.meta.env.BASE_URL}config.json`, { cache: 'no-cache' });
    if (!res.ok) throw new Error('missing');
    data = await res.json();
  } catch {
    throw new ApiError({ kind: 'config' });
  }
  const config = parseConfig(data);
  if (!config) throw new ApiError({ kind: 'config' });
  return config;
}

async function github<T>(path: string): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`https://api.github.com${path}`, {
      headers: { Accept: 'application/vnd.github+json' },
    });
  } catch {
    throw new ApiError({ kind: 'network' });
  }
  if (res.ok) {
    try {
      return (await res.json()) as T;
    } catch {
      throw new ApiError({ kind: 'network' });
    }
  }
  if ((res.status === 403 || res.status === 429) && res.headers.get('x-ratelimit-remaining') === '0') {
    const reset = Number(res.headers.get('x-ratelimit-reset'));
    throw new ApiError({
      kind: 'rate-limit',
      resetAt: Number.isFinite(reset) && reset > 0 ? new Date(reset * 1000) : null,
    });
  }
  if (res.status === 404 || res.status === 410) throw new ApiError({ kind: 'not-found' });
  throw new ApiError({ kind: 'other', status: res.status });
}

const repoPath = (c: RepoConfig) => `/repos/${encodeURIComponent(c.owner)}/${encodeURIComponent(c.repo)}`;

export async function listJobs(config: RepoConfig): Promise<GitHubIssue[]> {
  const issues = await github<GitHubIssue[]>(`${repoPath(config)}/issues?labels=job&state=all&per_page=30`);
  return Array.isArray(issues) ? issues.filter((i) => i && !i.pull_request) : [];
}

export function getJob(config: RepoConfig, number: number): Promise<GitHubIssue> {
  return github<GitHubIssue>(`${repoPath(config)}/issues/${number}`);
}

export async function getComments(config: RepoConfig, number: number): Promise<CommentLike[]> {
  const comments = await github<CommentLike[]>(`${repoPath(config)}/issues/${number}/comments?per_page=100`);
  return Array.isArray(comments) ? comments : [];
}
