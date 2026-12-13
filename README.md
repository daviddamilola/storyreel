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
| | `kokoro` | An open voice model (Kokoro) that runs on the CPU, on Intel or ARM; no account needed |
| | `voicestudio` | Your cloned voice from a [VoiceStudio](https://github.com/daviddamilola/VoiceStudio) app running on this Mac |
| Moving clips | `none` | Stills with slow pan and zoom |
| | `folder` | Like the picture folder, for scenes marked as moving, with a daily limit |
| | `gemini` | Gemini API video model (Omni Flash) animates each moving scene from its picture; paid per second, with a daily limit |
| Music | `none` | Narration only |
| | `score` | An orchestral score written for the story, which builds to the climax |
| | `file` | Your own music track, looped and faded, via `STORYREEL_MUSIC_FILE` |

### Fully automatic, with no browser

With these settings nothing waits for a person except storyboard approval (and `STORYREEL_AUTO_APPROVE=1` removes that too):

```
STORYREEL_SCRIPT_PROVIDER=gemini
STORYREEL_IMAGE_PROVIDER=gemini
STORYREEL_CLIP_PROVIDER=gemini
STORYREEL_TTS_PROVIDER=kokoro
STORYREEL_MUSIC_PROVIDER=score
GEMINI_API_KEY=...
```

The Gemini API key needs billing turned on: pictures and video have no free tier. Video is the main cost, so `STORYREEL_CLIP_DAILY_BUDGET` caps how many clips are requested per day (failed requests count, because they may still be billed). `GEMINI_VIDEO_RESOLUTION=360p` is the cheapest setting; `GEMINI_VIDEO_MODEL` selects the model.

### Running the worker somewhere other than your Mac

The worker only makes outbound requests, so it runs on any machine with Node 22, ffmpeg and (for the score) Python. `worker/Dockerfile` builds an image with all three:

```sh
docker build -t storyreel-worker worker
docker run -d --restart unless-stopped --env-file worker/.env -v storyreel-data:/data storyreel-worker
```

Use the `kokoro` narration provider there: it needs no other service, and the image already includes it. (`say` exists only on macOS, and VoiceStudio would have to be reachable at `STORYREEL_VOICESTUDIO_URL`.) Only one worker should run against a repository at a time.

### Narration with Kokoro

```sh
pip install kokoro-onnx soundfile
```

```
STORYREEL_TTS_PROVIDER=kokoro
STORYREEL_KOKORO_VOICE=bm_george     # British male storyteller (the default)
```

The first narration downloads the model (about 340 MB) into the work folder. Voice names starting with `b` are British and with `a` American, for example `bf_emma`, `bm_lewis`, `am_michael`, `af_heart`; an unknown name lists all of them. `STORYREEL_KOKORO_SPEED` (default 0.93) sets the pace.

### Narration in your own voice (VoiceStudio)

1. In VoiceStudio, create a voice profile from a clean recording of the voice (15 seconds or more) and name it.
2. Keep VoiceStudio running, and set in `worker/.env`:

```
STORYREEL_TTS_PROVIDER=voicestudio
STORYREEL_VOICESTUDIO_VOICE=Dave      # the profile's name or id
```

The worker calls VoiceStudio's local API (`http://localhost:3900/v1/audio/speech`) once per scene. Only clone a voice whose owner has agreed to it.

### Orchestral score

`STORYREEL_MUSIC_PROVIDER=score` writes music for each video and mixes it under the narration, dipping while the narrator speaks. The music follows a mood for each scene (`ominous`, `menace`, `fear`, `hopeful`, `tense`, `resolve`, `quiet`, `march`, `rally`, and `climax` for the last scene). The Gemini script provider chooses the moods and the words where the climax lands; otherwise a standard arc is used. The video gains about five seconds at the end for the finale.

It needs Python 3 with three packages:

```sh
pip install numpy pretty_midi
pip install --no-deps tinysoundfont
```

The instruments come from a General MIDI soundfont. A small one ships with `pretty_midi`; for a richer orchestra, point `STORYREEL_SOUNDFONT` at a larger `.sf2` file. `STORYREEL_MUSIC_VOLUME` (default 1) turns the music up or down.

Moving clips no longer loop: a short clip plays once, slightly slowed, then holds its last frame. In the last scene of a scored video the clip waits on its first frame so the action lands on the musical climax.

The `folder` providers are the hook for free web apps: generate the picture or clip wherever you like, save it as `scene-03.png` or `scene-03.mp4` in `~/.storyreel/job-<number>/inbox/`, and the worker carries on at its next pass. A browser script can do the dropping for you; none is included.

## Develop

```sh
cd worker && npm test                 # offline tests, need ffmpeg
cd site && npm install && npm run dev # local site
```

`CONTRACT.md` describes the issue format, the status comment and the interface between the worker's queue and media halves.

## Deploy the site

Pushing to `main` runs `.github/workflows/pages.yml`, which builds `site/` and publishes it. In the repository settings, Pages must have its source set to **GitHub Actions**. The owner and repository the site reads from are in `site/public/config.json`.
