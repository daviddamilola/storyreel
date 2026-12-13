import { useCallback, useEffect, useState } from 'react';
import { listJobs, toProblem } from './api.ts';
import type { GitHubIssue, Problem } from './api.ts';
import { displayTitle, stageFromLabels } from './lib/storyreel.ts';
import type { RepoConfig } from './lib/storyreel.ts';
import { ProblemBox, StatusChip, formatDate, formatDateTime } from './ui.tsx';

export function Jobs({ config }: { config: RepoConfig }) {
  const [jobs, setJobs] = useState<GitHubIssue[] | null>(null);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [loading, setLoading] = useState(true);
  const [checkedAt, setCheckedAt] = useState<Date | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setJobs(await listJobs(config));
      setProblem(null);
      setCheckedAt(new Date());
    } catch (e) {
      setProblem(toProblem(e));
    } finally {
      setLoading(false);
    }
  }, [config]);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <>
      <div className="title-row">
        <h1>Videos</h1>
        <button type="button" className="btn btn-quiet" onClick={() => void load()} disabled={loading}>
          {loading ? 'Checking…' : 'Refresh'}
        </button>
      </div>
      <p className="hint" aria-live="polite">
        {checkedAt
          ? `Last checked ${formatDateTime(checkedAt)}. This list does not update by itself.`
          : loading
            ? 'Fetching the list…'
            : ''}
      </p>

      {problem && <ProblemBox problem={problem} what="list" onRetry={() => void load()} />}

      {!problem && jobs && jobs.length === 0 && (
        <div className="box box-note">
          <h2>No videos yet</h2>
          <p>
            Nothing has been asked for so far. <a href="#/">Make the first one</a>.
          </p>
        </div>
      )}

      {jobs && jobs.length > 0 && (
        <ul className="job-list">
          {jobs.map((job) => (
            <li key={job.number}>
              <a className="job-card" href={`#/job/${job.number}`}>
                <span className="job-title">{displayTitle(job.title)}</span>
                <StatusChip stage={stageFromLabels(job.labels)} />
                <span className="job-meta">
                  Asked for by {job.user?.login ?? 'someone'} on {formatDate(job.created_at)}
                </span>
              </a>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
