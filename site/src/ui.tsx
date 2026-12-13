import type { Problem } from './api.ts';
import { stageWords } from './lib/storyreel.ts';
import type { Stage } from './lib/storyreel.ts';

const STAGE_MARK: Record<Stage, string> = {
  queued: '…',
  scripting: '✎',
  'awaiting-approval': '?',
  rendering: '▶',
  'waiting-credits': 'Ⅱ',
  'needs-attention': '!',
  done: '✓',
  failed: '✕',
};

/** Status is always written out in words; the mark and colour are extras. */
export function StatusChip({ stage }: { stage: Stage | null }) {
  return (
    <span className={`chip chip-${stage ?? 'unknown'}`}>
      <span className="chip-mark" aria-hidden="true">
        {stage ? STAGE_MARK[stage] : '·'}
      </span>
      {stageWords(stage)}
    </span>
  );
}

export function formatDate(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}

export function formatDateTime(value: string | Date | null | undefined): string {
  if (!value) return '';
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString(undefined, { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
}

function problemText(problem: Problem, what: 'list' | 'job'): { title: string; body: string } {
  switch (problem.kind) {
    case 'config':
      return {
        title: 'This site is not set up yet',
        body: 'The settings file (config.json) is missing or does not name a GitHub owner and repo. Please tell the person who runs StoryReel.',
      };
    case 'not-found':
      return what === 'job'
        ? { title: 'We could not find that video', body: 'Check the number in the link, or go back to the list of videos.' }
        : {
            title: 'We could not find the StoryReel project on GitHub',
            body: 'It may not have been created yet, or it may be private. Please tell the person who runs StoryReel.',
          };
    case 'rate-limit': {
      const when = problem.resetAt
        ? problem.resetAt.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
        : null;
      return {
        title: 'Too many checks for now',
        body: when
          ? `GitHub only lets this page check 60 times an hour. You can try again after ${when}.`
          : 'GitHub only lets this page check 60 times an hour. Please try again in a little while.',
      };
    }
    case 'network':
      return { title: 'We could not reach GitHub', body: 'Check your internet connection, then try again.' };
    default:
      return {
        title: 'Something went wrong',
        body: `GitHub answered with an error (code ${problem.status}). Please try again in a minute.`,
      };
  }
}

export function ProblemBox({
  problem,
  what,
  onRetry,
}: {
  problem: Problem;
  what: 'list' | 'job';
  onRetry?: () => void;
}) {
  const { title, body } = problemText(problem, what);
  return (
    <div className="box box-problem" role="alert">
      <h2>{title}</h2>
      <p>{body}</p>
      {onRetry && problem.kind !== 'config' && (
        <button type="button" className="btn btn-quiet" onClick={onRetry}>
          Try again
        </button>
      )}
    </div>
  );
}
