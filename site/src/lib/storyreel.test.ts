import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  STAGES,
  STATUS_MARKER,
  buildPrefillUrl,
  displayTitle,
  findStatus,
  isActiveStage,
  parseConfig,
  parseIssueBody,
  parseStatusComment,
  stageFromLabels,
  stageWords,
} from './storyreel.ts';

const comment = (json: string) => `${STATUS_MARKER}\n\`\`\`json\n${json}\n\`\`\``;

const full = {
  stage: 'awaiting-approval',
  progress: 0.5,
  message: 'Pictures are ready to check.',
  updatedAt: '2026-12-11T10:00:00Z',
  title: 'David and the Giant',
  storyboard: [
    { n: 1, narration: 'A boy looked after sheep.', imageUrl: 'https://github.com/o/r/releases/download/job-3/scene-01.jpg', motion: false },
    { n: 2, narration: 'A giant shouted.', imageUrl: null, motion: true },
  ],
  videoUrl: null,
  durationSec: null,
  error: null,
};

test('status comment: valid JSON is parsed', () => {
  const s = parseStatusComment(comment(JSON.stringify(full, null, 2)));
  assert.ok(s);
  assert.equal(s.stage, 'awaiting-approval');
  assert.equal(s.progress, 0.5);
  assert.equal(s.message, 'Pictures are ready to check.');
  assert.equal(s.title, 'David and the Giant');
  assert.equal(s.storyboard.length, 2);
  assert.equal(s.storyboard[0].imageUrl, full.storyboard[0].imageUrl);
  assert.equal(s.storyboard[1].imageUrl, null);
  assert.equal(s.storyboard[1].motion, true);
  assert.equal(s.videoUrl, null);
});

test('status comment: Windows line endings and a done job', () => {
  const body = comment(JSON.stringify({ ...full, stage: 'done', progress: 1, videoUrl: 'https://github.com/o/r/releases/download/job-3/storyreel-3.mp4', durationSec: 62 })).replace(/\n/g, '\r\n');
  const s = parseStatusComment(body);
  assert.ok(s);
  assert.equal(s.stage, 'done');
  assert.equal(s.videoUrl, 'https://github.com/o/r/releases/download/job-3/storyreel-3.mp4');
  assert.equal(s.durationSec, 62);
});

test('status comment: missing marker, missing block or empty body gives null', () => {
  assert.equal(parseStatusComment('/approve'), null);
  assert.equal(parseStatusComment('```json\n{"stage":"done"}\n```'), null);
  assert.equal(parseStatusComment(STATUS_MARKER), null);
  assert.equal(parseStatusComment(`${STATUS_MARKER}\nno block here`), null);
  assert.equal(parseStatusComment(''), null);
  assert.equal(parseStatusComment(null), null);
  assert.equal(parseStatusComment(undefined), null);
  assert.equal(parseStatusComment(42), null);
});

test('status comment: malformed JSON gives null and never throws', () => {
  assert.equal(parseStatusComment(comment('{ "stage": "done", ')), null);
  assert.equal(parseStatusComment(comment('not json at all')), null);
  assert.equal(parseStatusComment(comment('')), null);
  assert.equal(parseStatusComment(comment('[1,2,3]')), null);
  assert.equal(parseStatusComment(comment('"done"')), null);
  assert.equal(parseStatusComment(comment('null')), null);
  assert.equal(parseStatusComment(comment('{"stage":"exploded"}')), null);
  assert.equal(parseStatusComment(comment('{"progress":0.4}')), null);
});

test('status comment: wrong field types are tidied, not trusted', () => {
  const s = parseStatusComment(
    comment(
      JSON.stringify({
        stage: 'rendering',
        progress: 7,
        message: 12,
        updatedAt: 'yesterday-ish',
        storyboard: [null, 'x', { narration: 'Only words' }, { n: 9, narration: 5, imageUrl: 'javascript:alert(1)', motion: 'yes' }],
        videoUrl: 'http://insecure.example/video.mp4',
      }),
    ),
  );
  assert.ok(s);
  assert.equal(s.progress, 1);
  assert.equal(s.message, null);
  assert.equal(s.updatedAt, null);
  assert.equal(s.videoUrl, null);
  assert.deepEqual(s.storyboard, [
    { n: 3, narration: 'Only words', imageUrl: null, motion: false },
    { n: 9, narration: '', imageUrl: null, motion: false },
  ]);
  const noBoard = parseStatusComment(comment('{"stage":"queued","storyboard":"none","progress":-2}'));
  assert.ok(noBoard);
  assert.deepEqual(noBoard.storyboard, []);
  assert.equal(noBoard.progress, 0);
});

test('findStatus: picks the trusted status comment and ignores look-alikes', () => {
  const good = comment(JSON.stringify(full));
  const fake = comment(JSON.stringify({ ...full, stage: 'done', videoUrl: 'https://evil.example/x.mp4' }));
  const found = findStatus([
    { body: '/approve', author_association: 'COLLABORATOR' },
    { body: fake, author_association: 'NONE' },
    { body: comment('{broken'), author_association: 'OWNER' },
    { body: good, author_association: 'OWNER' },
  ]);
  assert.ok(found);
  assert.equal(found.stage, 'awaiting-approval');
  assert.equal(findStatus([{ body: fake, author_association: 'CONTRIBUTOR' }]), null);
  assert.equal(findStatus([{ body: fake }]), null);
  assert.equal(findStatus([]), null);
  assert.equal(findStatus(null), null);
  assert.equal(findStatus([{ body: null, author_association: 'OWNER' }]), null);
});

test('label to stage mapping', () => {
  for (const stage of STAGES) {
    assert.equal(stageFromLabels([{ name: 'job' }, { name: `status:${stage}` }]), stage);
    assert.notEqual(stageWords(stage), 'Status not known yet');
  }
  assert.equal(stageFromLabels(['job', 'status:rendering']), 'rendering');
  assert.equal(stageFromLabels([{ name: 'Status:Done' }]), 'done');
  assert.equal(stageFromLabels([{ name: 'job' }]), null);
  assert.equal(stageFromLabels([{ name: 'status:banana' }]), null);
  assert.equal(stageFromLabels([{ name: 'status:banana' }, { name: 'status:failed' }]), 'failed');
  assert.equal(stageFromLabels([{}, { name: null }]), null);
  assert.equal(stageFromLabels([]), null);
  assert.equal(stageFromLabels(null), null);
  assert.equal(stageFromLabels(undefined), null);
  assert.equal(stageWords(null), 'Status not known yet');
  assert.equal(stageWords('done'), 'Ready to watch');
});

test('active stages keep refreshing, finished ones do not', () => {
  assert.equal(isActiveStage('done'), false);
  assert.equal(isActiveStage('failed'), false);
  assert.equal(isActiveStage('rendering'), true);
  assert.equal(isActiveStage('waiting-credits'), true);
  assert.equal(isActiveStage(null), true);
});

test('prefill URL: structure and encoding', () => {
  const url = buildPrefillUrl(
    { owner: 'daviddamilola', repo: 'storyreel' },
    {
      topic: '  David & Goliath, 1 Samuel 17? #1 ',
      age: '3-7',
      style: 'picture-book',
      length: 'short',
      notes: 'Keep it gentle\nNo scary faces = 100% + más',
    },
  );
  assert.ok(url.startsWith('https://github.com/daviddamilola/storyreel/issues/new?template=video-job.yml&title='));
  assert.equal(url.split('?').length, 2, 'only one ? in the URL');
  assert.ok(!url.includes('#'), 'no raw # that would cut the URL short');
  assert.ok(!url.includes(' '), 'no raw spaces');
  assert.ok(url.includes('title=Video%3A%20David%20%26%20Goliath%2C%201%20Samuel%2017%3F%20%231&'));
  assert.ok(url.includes('notes=Keep%20it%20gentle%0ANo%20scary%20faces%20%3D%20100%25%20%2B%20m%C3%A1s'));

  const parsed = new URL(url);
  assert.deepEqual([...parsed.searchParams.keys()], ['template', 'title', 'topic', 'age', 'style', 'length', 'notes']);
  assert.equal(parsed.searchParams.get('template'), 'video-job.yml');
  assert.equal(parsed.searchParams.get('title'), 'Video: David & Goliath, 1 Samuel 17? #1');
  assert.equal(parsed.searchParams.get('topic'), 'David & Goliath, 1 Samuel 17? #1');
  assert.equal(parsed.searchParams.get('age'), '3-7');
  assert.equal(parsed.searchParams.get('style'), 'picture-book');
  assert.equal(parsed.searchParams.get('length'), 'short');
  assert.equal(parsed.searchParams.get('notes'), 'Keep it gentle\nNo scary faces = 100% + más');
});

test('prefill URL: empty notes still sent as an empty field', () => {
  const url = buildPrefillUrl({ owner: 'o', repo: 'r' }, { topic: 'Noah', age: '5-9', style: 'animated', length: 'medium', notes: '' });
  assert.equal(url, 'https://github.com/o/r/issues/new?template=video-job.yml&title=Video%3A%20Noah&topic=Noah&age=5-9&style=animated&length=medium&notes=');
});

test('issue body is parsed by heading', () => {
  const body = [
    '### Topic', '', 'David and Goliath, 1 Samuel 17', '',
    '### Age range', '', '3-7', '',
    '### Style', '', 'picture-book', '',
    '### Length', '', 'short', '',
    '### Notes', '', '_No response_', '',
  ].join('\n');
  assert.deepEqual(parseIssueBody(body), {
    topic: 'David and Goliath, 1 Samuel 17',
    age: '3-7',
    style: 'picture-book',
    length: 'short',
    notes: '',
  });
  const multi = parseIssueBody('### Notes\r\n\r\nLine one\r\nLine two\r\n\r\n### Something else\r\n\r\nignored\r\n### Topic\r\n\r\nJonah');
  assert.equal(multi.notes, 'Line one\nLine two');
  assert.equal(multi.topic, 'Jonah');
  assert.deepEqual(parseIssueBody(null), { topic: '', age: '', style: '', length: '', notes: '' });
  assert.deepEqual(parseIssueBody('free text, no headings'), { topic: '', age: '', style: '', length: '', notes: '' });
});

test('config and titles', () => {
  assert.deepEqual(parseConfig({ owner: 'daviddamilola', repo: 'storyreel' }), { owner: 'daviddamilola', repo: 'storyreel' });
  assert.equal(parseConfig({ owner: 'a/b', repo: 'r' }), null);
  assert.equal(parseConfig({ owner: 'a' }), null);
  assert.equal(parseConfig(null), null);
  assert.equal(parseConfig('x'), null);
  assert.equal(displayTitle('Video: Jonah and the big fish'), 'Jonah and the big fish');
  assert.equal(displayTitle(''), 'Untitled video');
  assert.equal(displayTitle(undefined), 'Untitled video');
});
