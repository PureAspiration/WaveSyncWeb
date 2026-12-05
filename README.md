# WaveSync (web)

Puts a headset or voice recorder track onto video clips, inside the browser. Nothing is uploaded.
It is the web version of the WaveSync Python script. The look follows Contrails.

## Run locally

Serve this folder with any static server, then open <http://localhost:8765/>:

    python -m http.server 8765

Browsers only allow the media features on `https://` or `localhost`. A phone that opens this computer's
network address over `http://` will be told the browser is unsupported, so test phones on the deployed site.

## Tests

    node --test

## Deploy

    node deploy/deploy.mjs           # check only, writes nothing
    node deploy/deploy.mjs deploy    # upload, purge Cloudflare, verify

Both need Node 22 or later, Git, curl, a clean `main` branch and a `.env.deploy` file in this folder.
`--skip-tests` skips the test run.

The script uploads the Git-tracked files named in `DEPLOY_FILES` over FTPS, HTML last, and never deletes anything
on the server. It purges only the cache under `SITE_URL`. Browsers keep the scripts for up to four hours, so reload
the page after a deploy, or old and new scripts can mix.

The script holds nothing specific to this project, so it can be copied to another one with its own `.env.deploy`.
It has no version check and no service worker handling.

### Settings

Save this as `.env.deploy` and fill it in. Git ignores it; never commit real values. Keep each value in single quotes.

```sh
# Public address of the deployed folder, ending in /.
SITE_URL='https://example.com/app/'

# FTPS server. FTP_HOST must match the server's certificate.
FTP_HOST='ftp.example.com'
# Optional: IP address to connect to, if FTP_HOST resolves elsewhere (for example to a CDN).
FTP_ADDRESS=''
FTP_USERNAME=''
FTP_PASSWORD=''
# Folder on the server, relative to the FTP account's home.
FTP_REMOTE_DIR='app'

# Cloudflare client v4 API base, ending in /. The token needs cache purge permission on the zone.
CF_API_URL='https://api.cloudflare.com/client/v4/'
CF_ZONE_ID=''
CF_API_TOKEN=''

# Files and folders to upload, separated by spaces.
DEPLOY_FILES='index.html styles.css app.js manual.js worker.js dsp.js mp4meta.js alac.js vendor'
# Text the server's current index.html must contain. Stops a deploy into the wrong folder.
SITE_MARKER='<title>WaveSync</title>'
TEST_COMMAND='node --test'
# Optional: path:header-name pairs the live site must serve, separated by spaces.
REQUIRE_HEADERS='worker.js:content-security-policy'
```

## Files

- `index.html`, `styles.css`, `app.js`: the page.
- `manual.js`: "Adjust by hand", offered on each finished video: slide the recording under the video's sound,
  listen to both, watch the picture, compare peaks on the match graph, and remake the video at the chosen spot.
  Dragging the video sound moves the playback cursor; dragging the time ruler scrolls.
- `worker.js`: reads, matches, mixes and writes each video off the main thread.
- `dsp.js`: dates, filtering, resampling and matching. Matching is the same method as the Python script: the
  video audio (the whole clip unless limited in Settings) in 10 s pieces, each compared with the recording and corrected for the recording's loudness. A part of the video
  whose pieces clearly fit somewhere else (100 ms to 5 s away) is reported as "Out of step", with its position.
  Unless the match is weak, other places (at least 1 s away) scoring 0.8 of the best or more are listed as "More than
  one match".
- `alac.js`: Apple Lossless decoder, ported from Apple's (Apache 2.0), because browsers cannot decode ALAC.
  `tests/alac.test.js` checks it bit for bit against ffmpeg using the small files in `tests/fixtures/`.
- `mp4meta.js`: copies the original video's dates and metadata onto the output.
- `vendor/`: Mediabunny 1.66.5 (MPL 2.0) and `@mediabunny/aac-encoder` 1.66.5, which includes FFmpeg
  (LGPL 2.1). The AAC encoder only loads in browsers that cannot encode AAC themselves.

## Limits

- Videos must be MP4 or MOV.
- Phones have little memory. The audio is written in step with the copied video, so the video does not pile up in
  memory. Where private browser storage is unavailable (as it may be in Private Browsing), a phone refuses videos
  over 150 MB. If the page is killed while working, the next visit says which step was under way.
- A web page cannot set a file's created or modified times. The dates stored inside the video are kept.
- The page's Content-Security-Policy does not cover `worker.js`. On the live site a Cloudflare Response
  Header Transform Rule sets that header. A local server does not, so a change that breaks the worker's policy
  shows up only after deploying.
