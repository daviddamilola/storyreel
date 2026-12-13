import { useState } from 'react';
import type { FormEvent } from 'react';
import { buildPrefillUrl } from './lib/storyreel.ts';
import type { JobForm, RepoConfig } from './lib/storyreel.ts';

const STYLES = [
  {
    value: 'picture-book',
    name: 'Picture book',
    hint: 'Still pictures with gentle movement. Ready the same day.',
  },
  {
    value: 'animated',
    name: 'Animated',
    hint: 'A few moving scenes. Can take a day or two.',
  },
];

const LENGTHS = [
  { value: 'short', name: 'Short', hint: 'About 6 scenes.' },
  { value: 'medium', name: 'Medium', hint: 'About 10 scenes.' },
];

export function NewVideo({ config }: { config: RepoConfig }) {
  const [form, setForm] = useState<JobForm>({
    topic: '',
    age: '3-7',
    style: 'picture-book',
    length: 'short',
    notes: '',
  });
  const [topicError, setTopicError] = useState(false);
  const [openedUrl, setOpenedUrl] = useState<string | null>(null);

  const set = (key: keyof JobForm, value: string) => setForm((f) => ({ ...f, [key]: value }));

  function submit(event: FormEvent) {
    event.preventDefault();
    if (form.topic.trim() === '') {
      setTopicError(true);
      document.getElementById('topic')?.focus();
      return;
    }
    const url = buildPrefillUrl(config, form);
    window.open(url, '_blank', 'noopener');
    setOpenedUrl(url);
  }

  return (
    <>
      <h1>Make a new story video</h1>
      <p className="lead">
        Tell us what the story is about. We write it, draw the pictures, read it aloud and turn it into a short video.
      </p>

      <div className="box box-note">
        <h2>Before you start</h2>
        <ul>
          <li>You need a free GitHub account. GitHub is the website that keeps the waiting list of videos.</li>
          <li>
            This form opens GitHub in a new tab with your answers filled in. Your video is only added to the list when
            you press <strong>Submit new issue</strong> there. (GitHub calls each request an "issue".)
          </li>
          <li>Only approved accounts are processed. Requests from other accounts stay on the list but are not made.</li>
        </ul>
      </div>

      <form onSubmit={submit} noValidate className="form">
        <div className="field">
          <label htmlFor="topic">What is the story about?</label>
          <p className="hint" id="topic-hint">
            A story, a person or a passage. For example: David and Goliath, 1 Samuel 17.
          </p>
          <input
            id="topic"
            name="topic"
            type="text"
            required
            maxLength={200}
            autoComplete="off"
            value={form.topic}
            aria-describedby={topicError ? 'topic-hint topic-error' : 'topic-hint'}
            aria-invalid={topicError || undefined}
            onChange={(e) => {
              set('topic', e.target.value);
              if (e.target.value.trim() !== '') setTopicError(false);
            }}
          />
          {topicError && (
            <p className="error" id="topic-error" role="alert">
              Please tell us what the story is about.
            </p>
          )}
        </div>

        <div className="field">
          <label htmlFor="age">Age range</label>
          <select id="age" name="age" value={form.age} onChange={(e) => set('age', e.target.value)}>
            <option value="3-7">3 to 7 years</option>
            <option value="5-9">5 to 9 years</option>
            <option value="8-12">8 to 12 years</option>
          </select>
        </div>

        <fieldset className="field">
          <legend>Style</legend>
          <div className="choices">
            {STYLES.map((s) => (
              <label key={s.value} className="choice">
                <input
                  type="radio"
                  name="style"
                  value={s.value}
                  checked={form.style === s.value}
                  onChange={() => set('style', s.value)}
                />
                <span>
                  <span className="choice-name">{s.name}</span>
                  <span className="choice-hint">{s.hint}</span>
                </span>
              </label>
            ))}
          </div>
        </fieldset>

        <fieldset className="field">
          <legend>Length</legend>
          <div className="choices">
            {LENGTHS.map((l) => (
              <label key={l.value} className="choice">
                <input
                  type="radio"
                  name="length"
                  value={l.value}
                  checked={form.length === l.value}
                  onChange={() => set('length', l.value)}
                />
                <span>
                  <span className="choice-name">{l.name}</span>
                  <span className="choice-hint">{l.hint}</span>
                </span>
              </label>
            ))}
          </div>
        </fieldset>

        <div className="field">
          <label htmlFor="notes">
            Notes <span className="optional">(optional)</span>
          </label>
          <p className="hint" id="notes-hint">
            Anything to include or leave out, such as names, tone or a lesson to end on.
          </p>
          <textarea
            id="notes"
            name="notes"
            rows={4}
            maxLength={2000}
            value={form.notes}
            aria-describedby="notes-hint"
            onChange={(e) => set('notes', e.target.value)}
          />
        </div>

        <button type="submit" className="btn btn-primary">
          Continue on GitHub
        </button>
        <p className="hint">Opens in a new tab. Nothing is sent until you press "Submit new issue" there.</p>
      </form>

      {openedUrl && (
        <div className="box box-next" role="status">
          <h2>One more step</h2>
          <p>
            GitHub should have opened in a new tab. Sign in if asked, then press <strong>Submit new issue</strong> to add
            your video to the list.
          </p>
          <p>
            Nothing opened?{' '}
            <a href={openedUrl} target="_blank" rel="noopener noreferrer">
              Open the GitHub form yourself
            </a>
            . Afterwards, <a href="#/jobs">see your video in the list</a>.
          </p>
        </div>
      )}
    </>
  );
}
