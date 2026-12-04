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

Upload this folder's contents to `/httpdocs/wavesync`, without `tests/` and without `.git/`, which would publish
the repository's history. Cloudflare and browsers cache the scripts for four hours, so after replacing files,
purge them in Cloudflare and reload the page, or old and new scripts mix.

## Files

- `index.html`, `styles.css`, `app.js`: the page.
- `manual.js`: "Adjust by hand", offered on each finished video: slide the recording under the video's sound,
  listen to both, watch the picture, compare peaks on the match graph, and remake the video at the chosen spot.
- `worker.js`: reads, matches, mixes and writes each video off the main thread.
- `dsp.js`: dates, filtering, resampling and matching. Matching is the same method as the Python script: the
  video audio (the whole clip unless limited in Settings) in 10 s pieces, each compared with the recording and corrected for the recording's loudness.
- `alac.js`: Apple Lossless decoder, ported from Apple's (Apache 2.0), because browsers cannot decode ALAC.
  `tests/alac.test.js` checks it bit for bit against ffmpeg using the small files in `tests/fixtures/`.
- `mp4meta.js`: copies the original video's dates and metadata onto the output.
- `vendor/`: Mediabunny 1.66.5 (MPL 2.0) and `@mediabunny/aac-encoder` 1.66.5, which includes FFmpeg
  (LGPL 2.1). The AAC encoder only loads in browsers that cannot encode AAC themselves.

## Limits

- Videos must be MP4 or MOV.
- A web page cannot set a file's created or modified times. The dates stored inside the video are kept.
- The page's Content-Security-Policy does not cover `worker.js`. On the live site a Cloudflare Response
  Header Transform Rule sets that header. A local server does not, so a change that breaks the worker's policy
  shows up only after deploying.
