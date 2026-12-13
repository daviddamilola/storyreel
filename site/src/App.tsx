import { useEffect, useState } from 'react';
import { loadConfig, toProblem } from './api.ts';
import type { Problem } from './api.ts';
import type { RepoConfig } from './lib/storyreel.ts';
import { JobDetail } from './JobDetail.tsx';
import { Jobs } from './Jobs.tsx';
import { NewVideo } from './NewVideo.tsx';
import { ProblemBox } from './ui.tsx';

type Route = { name: 'new' } | { name: 'jobs' } | { name: 'job'; number: number } | { name: 'missing' };

function parseRoute(hash: string): Route {
  const path = hash.replace(/^#/, '').replace(/\/+$/, '') || '/';
  if (path === '/' || path === '/new') return { name: 'new' };
  if (path === '/jobs') return { name: 'jobs' };
  const job = /^\/job\/(\d{1,9})$/.exec(path);
  if (job && Number(job[1]) > 0) return { name: 'job', number: Number(job[1]) };
  return { name: 'missing' };
}

function useRoute(): Route {
  const [route, setRoute] = useState(() => parseRoute(window.location.hash));
  useEffect(() => {
    const onChange = () => {
      setRoute(parseRoute(window.location.hash));
      window.scrollTo(0, 0);
      document.getElementById('main')?.focus({ preventScroll: true });
    };
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
  }, []);
  return route;
}

export function App() {
  const route = useRoute();
  const [config, setConfig] = useState<RepoConfig | null>(null);
  const [problem, setProblem] = useState<Problem | null>(null);

  useEffect(() => {
    loadConfig().then(setConfig, (e) => setProblem(toProblem(e)));
  }, []);

  useEffect(() => {
    const names = { new: 'New video', jobs: 'Videos', job: 'Video progress', missing: 'Page not found' };
    document.title = `${names[route.name]} · StoryReel`;
  }, [route.name]);

  const onJobs = route.name === 'jobs' || route.name === 'job';

  return (
    <>
      <a className="skip" href="#main" onClick={(e) => { e.preventDefault(); document.getElementById('main')?.focus(); }}>
        Skip to content
      </a>
      <header className="site-header">
        <div className="wrap header-inner">
          <a className="brand" href="#/">
            <span className="brand-mark" aria-hidden="true" />
            StoryReel
          </a>
          <nav aria-label="Main">
            <a href="#/" aria-current={route.name === 'new' ? 'page' : undefined}>
              New video
            </a>
            <a href="#/jobs" aria-current={onJobs ? 'page' : undefined}>
              Videos
            </a>
          </nav>
        </div>
      </header>
      <main id="main" className="wrap" tabIndex={-1}>
        {problem && <ProblemBox problem={problem} what="list" />}
        {!problem && !config && <p className="hint">Getting ready…</p>}
        {config && route.name === 'new' && <NewVideo config={config} />}
        {config && route.name === 'jobs' && <Jobs config={config} />}
        {config && route.name === 'job' && <JobDetail key={route.number} config={config} number={route.number} />}
        {route.name === 'missing' && (
          <div className="box box-note">
            <h1>Page not found</h1>
            <p>
              <a href="#/">Make a new video</a> or <a href="#/jobs">see all videos</a>.
            </p>
          </div>
        )}
      </main>
      <footer className="wrap site-footer">
        <p>StoryReel makes short narrated story videos for children.</p>
      </footer>
    </>
  );
}
