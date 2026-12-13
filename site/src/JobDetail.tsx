import { useCallback, useEffect, useRef, useState } from 'react';
import { getComments, getJob, toProblem } from './api.ts';
import type { GitHubIssue, Problem } from './api.ts';
import {
  displayTitle,
  findStatus,
  isActiveStage,
  issueUrl,
  parseIssueBody,
  stageFromLabels,
  stageWords,
} from './lib/storyreel.ts';
import type { RepoConfig, Stage, StatusJson } from './lib/storyreel.ts';
import { ProblemBox, StatusChip, formatDate, formatDateTime } from './ui.tsx';

const REFRESH_MS = 120_000;

const STAGE_HELP: Partial<Record<Stage, string>> = {
  'needs-attention':
    'The video is paused because the person who runs StoryReel has to do something by hand, such as adding a picture. It carries on by itself once they have.',
  'waiting-credits':
    "Today's free allowance for making pictures is used up, so the video is paused and carries on by itself tomorrow.",
  failed: 'This video stopped before it was finished. The person who runs StoryReel can start it again.',
  queued: 'Your video starts the next time the StoryReel computer is switched on.',
};

export function JobDetail({ config, number }: { config: RepoConfig; number: number }) {
  const [issue, setIssue] = useState<GitHubIssue | null>(null);
  const [status, setStatus] = useState<StatusJson | null>(null);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [loading, setLoading] = useState(true);
  const [checkedAt, setCheckedAt] = useState<Date | null>(null);
  const haveIssue = useRef(false);
  const busy = useRef(false);

  // A full check reads the request and its comments (two calls to GitHub).
  // The automatic check reads only the comments when it can, to stay inside GitHub's hourly limit.
  const load = useCallback(
    async (full: boolean) => {
      if (busy.current) return;
      busy.current = true;
      setLoading(true);
      try {
        const wantIssue = full || !haveIssue.current;
        const [nextIssue, comments] = await Promise.all([
          wantIssue ? getJob(config, number) : Promise.resolve(null),
          getComments(config, number),
        ]);
        let found = findStatus(comments);
        if (nextIssue) {
          if (nextIssue.pull_request) throw Object.assign(new Error('not a job'), { notJob: true });
          haveIssue.current = true;
          setIssue(nextIssue);
        } else if (!found) {
          // No status comment to read, so the label is the only source: fetch it.
          setIssue(await getJob(config, number));
          found = null;
        }
        setStatus(found);
        setProblem(null);
        setCheckedAt(new Date());
      } catch (e) {
        setProblem((e as { notJob?: boolean })?.notJob ? { kind: 'not-found' } : toProblem(e));
      } finally {
        busy.current = false;
        setLoading(false);
      }
    },
    [config, number],
  );

  useEffect(() => {
    haveIssue.current = false;
    setIssue(null);
    setStatus(null);
    setProblem(null);
    void load(true);
  }, [load]);

  const labelStage = issue ? stageFromLabels(issue.labels) : null;
  const stage: Stage | null = status?.stage ?? labelStage;
  const active = issue !== null && isActiveStage(stage);
  const paused = problem?.kind === 'rate-limit' || problem?.kind === 'not-found' || problem?.kind === 'config';
  const autoRefresh = active && !paused;

  useEffect(() => {
    if (!autoRefresh) return;
    let timer: number | undefined;
    let lastRun = Date.now();
    const tick = () => {
      lastRun = Date.now();
      void load(false);
    };
    const start = () => {
      if (timer === undefined) timer = window.setInterval(tick, REFRESH_MS);
    };
    const stop = () => {
      if (timer !== undefined) window.clearInterval(timer);
      timer = undefined;
    };
    const onVisibility = () => {
      if (document.hidden) {
        stop();
      } else {
        if (Date.now() - lastRun >= REFRESH_MS) tick();
        start();
      }
    };
    if (!document.hidden) start();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      stop();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [autoRefresh, load]);

  const githubLink = issueUrl(config, number);
  const request = issue ? parseIssueBody(issue.body) : null;
  const heading = status?.title ?? (issue ? displayTitle(issue.title) : `Video ${number}`);
  const percent = status?.progress != null ? Math.round(status.progress * 100) : null;

  return (
    <>
      <p className="back">
        <a href="#/jobs">← All videos</a>
      </p>
      <div className="title-row">
        <h1>{heading}</h1>
        <button type="button" className="btn btn-quiet" onClick={() => void load(true)} disabled={loading}>
          {loading ? 'Checking…' : 'Refresh'}
        </button>
      </div>

      {problem && <ProblemBox problem={problem} what="job" onRetry={() => void load(true)} />}

      {!issue && !problem && <p className="hint">Fetching the video…</p>}

      {issue && (
        <>
          <p className="job-meta">
            Asked for by {issue.user?.login ?? 'someone'} on {formatDate(issue.created_at)}
            {request?.age && ` · ages ${request.age}`}
            {request?.style && ` · ${request.style === 'picture-book' ? 'picture book' : request.style}`}
            {request?.length && ` · ${request.length}`}
          </p>

          <section className="box box-status" aria-label="Progress">
            <p className="status-line">
              <span className="status-label">Status</span> <StatusChip stage={stage} />
            </p>
            {percent !== null && (
              <div className="progress">
                <label htmlFor="job-progress">Progress: {percent}%</label>
                <progress id="job-progress" max={100} value={percent}>
                  {percent}%
                </progress>
              </div>
            )}
            {status?.message && <p className="status-message">{status.message}</p>}
            {status?.error && <p className="error">What went wrong: {status.error}</p>}
            {!status && (
              <p className="hint">
                {stage
                  ? 'No detailed progress has been posted yet, so this is the short status only.'
                  : 'No status has been posted for this video yet.'}
              </p>
            )}
            <p className="hint" aria-live="polite">
              {status?.updatedAt && `Last updated ${formatDateTime(status.updatedAt)}. `}
              {checkedAt && `Checked ${formatDateTime(checkedAt)}. `}
              {autoRefresh
                ? 'This page checks again every two minutes while it is open.'
                : active && paused
                  ? 'Automatic checking is paused.'
                  : ''}
            </p>
          </section>

          {stage === 'awaiting-approval' && (
            <section className="box box-action">
              <h2>The pictures are ready to check</h2>
              <p>
                Look through the pictures below. Nothing more happens until the person who asked for this video says it
                is good to go.
              </p>
              <ol>
                <li>
                  <a href={githubLink} target="_blank" rel="noopener noreferrer">
                    Open this video's page on GitHub
                  </a>{' '}
                  and scroll to the comment box at the bottom.
                </li>
                <li>
                  To go ahead, write <code>/approve</code> as the whole comment and post it.
                </li>
                <li>
                  To redo one picture, write <code>/regenerate</code> followed by its number, for example{' '}
                  <code>/regenerate 3</code>.
                </li>
              </ol>
            </section>
          )}

          {stage && stage !== 'awaiting-approval' && STAGE_HELP[stage] && (
            <section className="box box-note">
              <h2>{stageWords(stage)}</h2>
              <p>{STAGE_HELP[stage]}</p>
            </section>
          )}

          {status?.videoUrl && (
            <section aria-label="Finished video">
              <h2>Watch the video</h2>
              <video className="player" controls preload="metadata" playsInline src={status.videoUrl}>
                Your browser cannot play this video here. Use the download link below.
              </video>
              <p>
                <a className="btn btn-primary" href={status.videoUrl} download>
                  Download the video
                </a>
              </p>
              <p className="hint">If the video does not play here, download it and open it on your device.</p>
            </section>
          )}

          {status && status.storyboard.length > 0 && (
            <section aria-label="Storyboard">
              <h2>The story, scene by scene</h2>
              <ol className="scenes">
                {status.storyboard.map((scene) => (
                  <li key={scene.n} className="scene">
                    {scene.imageUrl ? (
                      <img src={scene.imageUrl} alt={`Picture for scene ${scene.n}`} loading="lazy" />
                    ) : (
                      <div className="scene-empty">Picture not ready yet</div>
                    )}
                    <div className="scene-text">
                      <p className="scene-head">
                        <span className="scene-n">Scene {scene.n}</span>
                        {scene.motion && <span className="tag">Moving scene</span>}
                      </p>
                      <p>{scene.narration}</p>
                    </div>
                  </li>
                ))}
              </ol>
            </section>
          )}

          <p className="hint">
            <a href={githubLink} target="_blank" rel="noopener noreferrer">
              See this video's page on GitHub
            </a>
          </p>
        </>
      )}
    </>
  );
}
