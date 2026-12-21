# Secure exam: Netflix-style protected questions for a PWA

Each question is drawn on a canvas **in the browser**, encoded to a one-frame H.264 video
(WebCodecs), packaged as fragmented MP4 and encrypted with Common Encryption (WebCrypto).
It then plays through the browser's DRM (Encrypted Media Extensions), exactly like a Netflix
film. With a **hardware** DRM licence, screenshots, screen recordings and Circle to Search
show a black box where the question is.

The server hands out the questions and the exam's key, gates the licence, and scores the
answers. No video processing runs on the server.

```
Browser: question → canvas → H.264 frame → encrypted fMP4 → <video> with EME
Server:  /api/exam/start → questions + exam key (answers stay on the server)
Licence: only while the exam is active → phone shows the question, captures show black
```

## Run it

```bash
node server.js                          # http://localhost:8080 — Node 18+, no npm install
DRM_MODE=widevine-test node server.js   # try the black screenshot on an Android phone (see below)
npm test                                # all tests (browser tests need Playwright + Chromium, ffmpeg)
```

| Setting | Values | Meaning |
|---|---|---|
| `DRM_MODE` | `clearkey` (default), `widevine-test`, `axinom` | See "DRM modes" below |
| `SCHEME` | `cenc` (default), `cbcs` | `cbcs` also suits Apple FairPlay later |
| `EXAM_MINUTES` | `30` | Time limit, enforced by the server |
| `SHOW_SCORE` | `false` (default), `true` | Show the score on submit. Off by default: a score per attempt lets anyone work out the answers by trial |
| `data/candidates.json` | `[{"code":"ABC123","name":"Asha"}]` | Optional. When present, candidates start with an access code (any letter case), and each code starts only one exam |
| `ADMIN_TOKEN` | any secret | Enables `POST /api/admin/reset-code` with `{"code":"ABC123"}` and header `Authorization: Bearer <ADMIN_TOKEN>`, to let a candidate start again (their unfinished exam is closed and recorded) |
| `FALLBACK` | `canvas` (default), `block` | What devices without hardware DRM get (see below) |
| `TRUST_PROXY` | `1` | Set when a reverse proxy or tunnel (nginx, serveo) is in front, so the start rate limit is per candidate, not per proxy |
| `STARTS_PER_MIN` | `60` | Exam starts allowed per client address per minute |
| `PORT` | `8080` | |

Results (with scores) are written to `data/results.jsonl` on the server. The server won't start if it
can't write there, and a submit only succeeds once the result is on disk.

## DRM modes

| Mode | Screenshots black? | Cost | Use for |
|---|---|---|---|
| `clearkey` | No | Free | Developing the app. Encrypted, but decrypted in software |
| `widevine-test` | On Android phones with Widevine L1 | Free | **Trying the black screenshot.** Uses Google's public test servers: not for real exams |
| `axinom` | Yes (Android L1, Windows PlayReady SL3000) | Paid provider | Real exams |

### Try the black screenshot for free (`widevine-test`)

```bash
DRM_MODE=widevine-test TRUST_PROXY=1 node server.js
ssh -R 80:localhost:8080 serveo.net     # gives an https link (DRM needs HTTPS)
```

Open the link in **Chrome on an Android phone**, start the exam, then take a screenshot or
use Circle to Search. The question area should come out black.

How it works: at start, the server gets a key for a random content id from Google's public
test key server (signer `widevine_test`, credentials published in the Shaka Packager docs).
The phone's licence request goes to our server, which checks the exam is still active and
forwards it to Google's test licence proxy.

What has been verified: Google's live key server accepts our signed requests (both `cenc`
and `cbcs`), and its licence proxy is reachable and accepts raw licence requests. What could
not be verified here: a full licence on a real phone, because headless Chromium has no
Widevine. That is the test to run on your Android phone. Google offers these servers for
development only, with no uptime promise.

If your server sits behind an HTTP proxy, start Node with `NODE_USE_ENV_PROXY=1` (Node 22.21+)
so it can reach Google's servers.

### Real exams (`axinom`)

1. Open an account with a multi-DRM provider. `drm/axinom.js` is written for **Axinom DRM**,
   which accepts content keys inline in a signed token, so the browser-side encryption works
   without any key upload. Add an adapter next to it for another provider.
2. Start with your credentials:
   ```bash
   DRM_MODE=axinom AXINOM_COM_KEY_ID=<guid> AXINOM_COM_KEY=<base64> node server.js
   ```
   Optional: `AXINOM_WV_CERT=<base64 Widevine service certificate>` saves one round trip per
   exam start on Android.
3. **Verify `drm/axinom.js` against your provider's current docs** (token field names and how
   inline keys are wrapped). It follows the documented format but has not been tested against
   a live Axinom account.
4. Serve over **HTTPS**, then test on a real Android phone and on Windows with Edge.

The licence token is minted per licence request and only for an active exam (valid for one
minute), so a submitted or expired exam gets no new licence. By default it demands hardware
security (Widevine `HW_SECURE_ALL`, PlayReady `3000`); devices without it get a clear
"can't show the exam here" message. Set `AXINOM_REQUIRE_HW=false` to let them in without
screenshot protection.

## Devices without hardware DRM: fallback

Many devices can't do hardware DRM: iPhones and iPads (Apple only allows FairPlay, not built
yet), old or budget Android phones with only software Widevine (L3), browsers too old for the
video encoder, Firefox, Edge in `widevine-test` mode, and in-app browsers (WhatsApp, Telegram,
Instagram) that block DRM.

By default (`FALLBACK=canvas`) these devices still take the exam with **basic protection**:
the question is drawn on a canvas and its pixels are split at random between alternating
frames with matching noise. The eye blends them; a screenshot or Circle to Search captures
one frame with about half the text mixed with noise. This makes text recognition unreliable
but a person can still read a captured frame, so treat it as a deterrent. Each result in
`data/results.jsonl` records `"protection": "hardware"` or `"fallback"`. Set `FALLBACK=block`
to refuse such devices instead (they are refused before an access code is used).

**Device check page:** open `/check.html` on a device that fails. It lists the browser,
Android and Chrome versions, whether it is an in-app browser, the video encoder, and every
Widevine / PlayReady / FairPlay / ClearKey security level the device accepts, with advice and
a **Copy results** button. Common fixes it suggests: open the link in Chrome (not an in-app
browser or incognito), allow "Protected content" in Chrome's site settings, update Chrome.

## Where captures go black (with hardware DRM)

| Device | Result |
|---|---|
| Android, Chrome or installed PWA (Widevine L1, most phones) | Black, including Circle to Search |
| Windows, Edge with PlayReady hardware DRM | Black on most modern PCs, in `axinom` mode only (`widevine-test` has no PlayReady, so Edge gets the fallback) |
| iPhone, iPad, Mac Safari | Fallback. Black needs FairPlay (Apple certificate + licence service), not built yet |
| Desktop Chrome on Mac or Linux, Firefox, L3 phones, Android with old Chrome | Fallback |

## Measured speed (headless Chromium, ClearKey, local server)

- First question on screen: **~70–150 ms** after pressing Start
- Draw, encode and encrypt one question: **~25–50 ms**
- Next question: **~10–30 ms** (preloaded in the background)

With a real licence server, add one licence round trip per exam (typically 150–400 ms) and,
on a phone's very first Widevine use, a one-time device setup of 1–3 s. Tick **Show timings**
on the page to see the numbers on your own devices.

## Reliability and safety

- **One question at a time:** navigation is serialised, so the video always matches the
  question number and answer buttons; fast clicks can't skip or submit by accident.
- **Answers are never lost:** each answer is saved with a sequence number (the newest wins,
  even if requests arrive out of order). An answer that can't be saved is kept on the device
  (it survives a reload), resent when the connection returns, and sent again with "Submit".
- **Submit asks for confirmation**, shows how many questions are answered, can be retried,
  and happens automatically when time runs out.
- **Reload or crash:** the exam reopens on the same device with its answers and remaining time.
  If the server can't be reached at that moment, the page offers "Try again" and keeps the exam.
- **Device check first:** the browser checks it can encode and play protected video before the
  exam starts, so an access code isn't used up on a device that can't run the exam.
- **The timer** counts the time remaining from the server, so a wrong device clock doesn't matter.
- **Errors are shown,** with a "Try again" button, instead of a blank question or an endless spinner
  (licence, key and decoder errors, and timeouts on every network call).
- **Server:** O(1) session lookup with hashed tokens, sessions expire, starts are rate-limited
  per address, bodies are validated (400/413 instead of 500), no path traversal.
- The exam covers itself when the tab or app loses focus, and blocks copy, right-click and print.

## Known limits

- The question text and the exam key reach the browser (needed to draw and encrypt on the
  device), so someone with developer tools on a laptop can read them. Phone protection is unaffected.
- A second phone's camera can still photograph the screen.
- Screen readers can't read the questions: the text exists only as protected video. Offer an
  accommodation (for example a proctored alternative) to candidates who need one.
- Sessions are kept in memory: move them to your database or Redis before running at scale.

## Tests

| Command | What it checks |
|---|---|
| `node test/unit.js` | Encryption subsamples, including encoders that make many slices |
| `node test/api.js` | Access codes, no score leak, validation, answer ordering, licence gate, results file |
| `node test/e2e.js cenc` / `cbcs` | Full exam in headless Chromium: the question **on screen** matches its label, fast clicks, reload, submit; ffmpeg decrypts the browser-made file to the reference image and fails with a wrong key |
| `node test/resilience.js` | Network loss on reload, unsaved answers surviving a reload, unsupported devices not using up a code, slow boot |
| `node test/widevine.js` | Widevine test mode against local fakes of Google's servers, and that the device gets the key server's PSSH |
| `LIVE=1 node test/widevine.js` | Also calls Google's real test key server and licence proxy |

## Files

| File | What it does |
|---|---|
| `public/secure-video.js` | WebCodecs H.264 encode, CENC/CBCS encryption, fMP4 boxes |
| `public/eme.js` | Picks Widevine, PlayReady or ClearKey; one key session per exam; licence exchange; playback |
| `public/render.js` | Draws a question onto a canvas |
| `public/fallback.js` | Split-frame canvas for devices without hardware DRM |
| `public/check.html` | Device check page |
| `public/app.js` | Exam flow: start, resume, navigation, answers, submit, timer, focus guard |
| `server.js` | Exam API, licence gate, scoring, results |
| `drm/widevine-test.js` | Google's public Widevine test servers (key fetch + licence forwarding) |
| `drm/axinom.js` | Short-lived, hardware-only licence tokens for Axinom |
| `data/exam.json` | Sample questions with answers (server side only) |
| `standalone/` | Static demo with an in-page mock server. Rebuild with `scripts/build-standalone.sh` |
| `demo/canvas-split.html` | The earlier split-frame canvas demo (fallback idea) |
