# StoryReel

Turn a topic into a short narrated story video for children.

- **Site** (`site/`, GitHub Pages): a form to queue a video and a page to follow its progress.
- **Queue**: GitHub itself. Each job is an issue in this repository; progress is one comment the worker keeps updated; pictures and the finished video are release assets.
- **Worker** (`worker/`): runs on the owner's Mac. Whenever the laptop is on it picks up queued jobs, writes the script, makes the pictures, narrates, assembles the video and uploads it.

There is no server and no database. If the laptop is closed, jobs simply wait.

## How a job moves

`queued` → `scripting` (script and pictures) → `awaiting approval` (check the storyboard) → `rendering` → `done`

Two side states pause a job until something changes:

- `needs attention`: a person has to do something, for example drop a picture into the job's inbox folder.
- `waiting for credits`: today's allowance for moving clips is used up; it continues tomorrow.

Commands, written as a comment on the job's issue by an approved account:

| Comment | Effect |
|---|---|
| `/approve` | Storyboard is fine, make the video |
| `/regenerate 3` | Redo the picture for scene 3 |
| `/retry` | Try a failed or paused job again |
| `/cancel` | Stop the job |

## Who can queue videos

The repository is public, so anyone can open an issue. The worker only acts on issues and commands from the GitHub accounts listed in `STORYREEL_ALLOWED_USERS`. Everything else is ignored.

## Set up the worker (macOS)

Needs Node 22 or newer and ffmpeg (`brew install node ffmpeg`). The worker has no npm dependencies.

Captions use ffmpeg's `drawtext` filter, which needs freetype. Homebrew's plain `ffmpeg` formula no longer includes it; install `ffmpeg-full` instead (it is keg-only) and point the worker at it in `.env`:

```sh
brew install ffmpeg-full
FFMPEG_PATH=/opt/homebrew/opt/ffmpeg-full/bin/ffmpeg
FFPROBE_PATH=/opt/homebrew/opt/ffmpeg-full/bin/ffprobe
```

```sh
cd worker
cp .env.example .env        # then fill it in
node src/index.js --setup   # creates the labels in the repository
node src/index.js --check   # prints what is configured
node src/index.js --once    # one pass over the queue
node src/index.js           # keep polling
```

`GITHUB_TOKEN` should be a fine-grained token limited to this repository with **Issues: read and write** and **Contents: read and write** (releases need Contents).

To start it automatically at login, see `worker/com.storyreel.worker.plist.example`.

### Providers

Each stage has a provider, chosen in `worker/.env`. Start with the mock providers to see the whole flow work, then switch one at a time.

| Stage | Provider | What it does |
|---|---|---|
| Script | `mock` | A fixed template, offline |
| | `gemini` | Gemini API text model (free tier covers this) |
| Pictures | `mock` | Plain coloured placeholders |
| | `gemini` | Gemini API image model ("Nano Banana"), paid per image |
| | `folder` | Writes each prompt to the job's `inbox/` folder and waits for you to drop the picture in |
| Narration | `mock` | Silence of the right length |
| | `say` | The macOS `say` voice |
| | `command` | Your own local TTS, via `STORYREEL_TTS_COMMAND` |
| Moving clips | `none` | Stills with slow pan and zoom |
| | `folder` | Like the picture folder, for scenes marked as moving, with a daily limit |

The `folder` providers are the hook for free web apps: generate the picture or clip wherever you like, save it as `scene-03.png` or `scene-03.mp4` in `~/.storyreel/job-<number>/inbox/`, and the worker carries on at its next pass. A browser script can do the dropping for you; none is included.

## Develop

```sh
cd worker && npm test                 # offline tests, need ffmpeg
cd site && npm install && npm run dev # local site
```

`CONTRACT.md` describes the issue format, the status comment and the interface between the worker's queue and media halves.

## Deploy the site

Pushing to `main` runs `.github/workflows/pages.yml`, which builds `site/` and publishes it. In the repository settings, Pages must have its source set to **GitHub Actions**. The owner and repository the site reads from are in `site/public/config.json`.
