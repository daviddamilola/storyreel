# StoryReel contract (shared by every part; do not change without the supervisor)

StoryReel turns a topic into a short narrated children's story video.
A static site (GitHub Pages) lets an allowed person queue a job; a worker on the
owner's Mac processes jobs whenever the laptop is on. GitHub itself is the backend.

## Repo layout
- `site/`    Vite + React + TypeScript static site. Base path `/storyreel/`.
- `worker/`  Node 22 ESM, plain JavaScript, ZERO npm dependencies (built-ins, global fetch, `ffmpeg`/`ffprobe` binaries only). Tests use `node --test`.
  - `worker/src/config.js`   (supervisor-owned, read-only for agents)
  - `worker/src/queue/**`    GitHub queue, job state machine, CLI entry `worker/src/index.js`
  - `worker/src/media/**`    script, images, narration, clips, assembly
- `.github/` issue form + Pages workflow (supervisor-owned)

## A job is a GitHub issue
- Label `job` plus exactly one status label:
  `status:queued` `status:scripting` `status:awaiting-approval` `status:rendering`
  `status:waiting-credits` `status:needs-attention` `status:done` `status:failed`
- Created from the issue form `video-job.yml` (labels `job`, `status:queued`). Field ids: `topic`, `age`, `style`, `length`, `notes`.
  Prefill URL: `https://github.com/{owner}/{repo}/issues/new?template=video-job.yml&title={title}&topic=..&age=..&style=..&length=..&notes=..`
- Issue-form bodies look like this (parse by heading; `_No response_` means empty):

      ### Topic

      David and Goliath, 1 Samuel 17

      ### Age range

      3-7

      ### Style

      picture-book

      ### Length

      short

      ### Notes

      _No response_

  `style` is `picture-book` (stills with pan and zoom) or `animated` (real clips for scenes flagged `motion`).
  `length` is `short` (about 6 scenes) or `medium` (about 10 scenes).
- SECURITY: the repo is public, so anyone can open an issue. The worker ignores any issue or
  command comment whose author login is not in `cfg.allowedUsers` (case-insensitive).

## Status comment (worker writes, site reads)
The worker keeps ONE comment per job, edited in place, whose body is exactly:

    <!-- storyreel:status -->
    ```json
    { ...StatusJson }
    ```

StatusJson:
    {
      "stage": "queued|scripting|awaiting-approval|rendering|waiting-credits|needs-attention|done|failed",
      "progress": 0.0-1.0,
      "message": "one human sentence",
      "updatedAt": "ISO-8601",
      "title": "story title or null",
      "storyboard": [ { "n": 1, "narration": "...", "imageUrl": "https://... or null", "motion": false } ],
      "videoUrl": "https://... or null",
      "durationSec": number or null,
      "error": "string or null"
    }

## Assets
Each job has a GitHub release with tag `job-<issueNumber>` (created by the worker). Scene images are
uploaded as `scene-01.jpg`, ... and the final video as `storyreel-<issueNumber>.mp4`.
Public URL form: `https://github.com/{owner}/{repo}/releases/download/job-<n>/<file>`.

## Commands (issue comments from an allowed user, whole comment is the command)
- `/approve`            storyboard approved, continue to rendering
- `/regenerate <n>`     redo the image for scene n, stay in awaiting-approval
- `/retry`              re-queue a failed or needs-attention job from its last good stage
- `/cancel`             mark failed with error "cancelled" and close the issue

## Job flow
queued -> scripting (script + all scene images) -> awaiting-approval (skipped when cfg.autoApprove)
-> rendering (narration, optional clips, assembly, upload) -> done (issue closed).
A provider that cannot finish now returns `pending`: the job goes to `status:needs-attention`
(a person must act, e.g. drop a file) or `status:waiting-credits` (daily budget used up) and is retried on later polls.
Every stage output is saved under `cfg.workDir/job-<n>/` with a `state.json`, so a restart resumes and never redoes finished work.

## Media interface (`worker/src/media/index.js`, all async, all take `cfg` last)
    generateScript({ topic, age, style, length, notes }, cfg)
      -> { title, styleGuide, characters:[{name, description}], scenes:[{ n, narration, imagePrompt, motion }] }
    generateImage({ scene, script, outPath, refPaths, jobDir }, cfg)
      -> { status:'done', path } | { status:'pending', kind:'needs-attention'|'waiting-credits', message }
    generateNarration({ text, outPath }, cfg)            -> { path, durationSec }   // outPath ends .wav
    generateClip({ scene, script, imagePath, outPath, jobDir }, cfg)
      -> { status:'done', path } | { status:'skipped' } | { status:'pending', kind, message }
    assemble({ script, scenes:[{ n, narration, imagePath, audioPath, durationSec, clipPath|null }], outPath }, cfg)
      -> { path, durationSec }     // 1920x1080, 30fps, H.264 + AAC mp4, captions burned in, short title card
Media functions never touch GitHub. Queue code never calls ffmpeg.
Providers (see config.js): script `gemini|mock`; image `gemini|folder|mock`; tts `kokoro|voicestudio|command|say|mock`; clip `none|folder|gemini`; music `none|score|file`.
A script may carry `mood` per scene and a top-level `climaxPhrase`; `assemble` uses them to write and time the score (music is made and mixed inside `assemble`, so the queue is unchanged).
`folder` providers write `<jobDir>/inbox/scene-NN.prompt.txt` and return `pending/needs-attention` until
`<jobDir>/inbox/scene-NN.(png|jpg|jpeg|webp)` (image) or `scene-NN.(mp4|mov|webm)` (clip) exists. This is the
hook for free web apps: a person or a browser script drops the result in.
`mock` providers must work offline with only ffmpeg, so the whole pipeline is testable.
