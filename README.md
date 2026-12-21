# Secure exam: Netflix-style protected questions for a PWA

Each question is drawn on a canvas **in the browser**, encoded to a one-frame H.264 video
(WebCodecs), packaged as fragmented MP4 and encrypted with Common Encryption (WebCrypto).
It then plays through the browser's DRM (Encrypted Media Extensions), exactly like a Netflix
film. With a **hardware** DRM licence, screenshots, screen recordings and Circle to Search
show a black box where the question is.

The server only does two small jobs: it hands out questions and a key per question, and it
signs the licence token. No video processing runs on the server.

```
Browser: question → canvas → H.264 frame → encrypted fMP4 → <video> with EME
Server:  /api/exam/start → questions + keys + signed DRM token (answers stay on the server)
DRM provider: token → hardware-only licence → phone shows the question, captures show black
```

## Run it

```bash
node server.js            # http://localhost:8080 — Node 18+, no npm install needed
node test/e2e.js cenc     # end-to-end test in headless Chromium (needs Playwright)
node test/e2e.js cbcs
```

| Setting | Values | Meaning |
|---|---|---|
| `DRM_MODE` | `clearkey` (default), `axinom` | ClearKey is for testing only: encrypted, but **does not** block screenshots |
| `SCHEME` | `cenc` (default), `cbcs` | `cbcs` also suits Apple FairPlay later |
| `EXAM_MINUTES` | `30` | Licences are refused after this, and after "Finish" |
| `PORT` | `8080` | |

## Measured speed (headless Chromium, ClearKey, local server)

- First question on screen: **~100–150 ms** after pressing Start
- Draw, encode and encrypt one question: **~30–50 ms**
- Next question: **~30 ms** (preloaded in the background)

On a real phone with a real licence server, add the network round trip to the provider
(typically 150–400 ms, once per exam: all question keys are in one licence) and, on a
phone's very first Widevine use, a one-time device setup of 1–3 s. Tick **Show timings**
on the page to see the numbers on your own devices.

## Go live: hardware DRM

1. Open an account with a multi-DRM provider. `drm/axinom.js` is written for **Axinom DRM**,
   which accepts content keys inline in a signed token, so the browser-side encryption works
   without any key upload. DoveRunner (formerly PallyCon) has a similar feature; add an
   adapter next to `axinom.js` if you choose it.
2. Set the environment and start:
   ```bash
   DRM_MODE=axinom AXINOM_COM_KEY_ID=<guid> AXINOM_COM_KEY=<base64> node server.js
   ```
3. **Verify `drm/axinom.js` against your provider's current docs** (token field names and how
   inline keys are wrapped). It was written from the documented format and has not been tested
   against a live Axinom account.
4. Serve over **HTTPS** (EME refuses plain HTTP, except on localhost), then test on a real
   Android phone: take a screenshot and try Circle to Search. Both should show black.

By default the token demands hardware security (Widevine `HW_SECURE_ALL`, PlayReady `3000`).
Devices without it get a clear "can't show the exam here" message instead of an unprotected
exam. Set `AXINOM_REQUIRE_HW=false` to let them in without screenshot protection.

## Where captures go black (with hardware DRM)

| Device | Result |
|---|---|
| Android, Chrome or installed PWA (Widevine L1, most phones) | Black, including Circle to Search |
| Windows, Edge, or Chrome with hardware DRM | Black on most modern PCs |
| iPhone, iPad, Mac Safari | Needs FairPlay. Not built yet: use `SCHEME=cbcs` and add a FairPlay adapter |
| Desktop Chrome on Mac or Linux, Firefox, cheap L3 phones | Not black: blocked by default (see above) |

## Extra layers (on every device)

- A moving watermark with the candidate's name, session and time sits **over** the video as
  HTML, so it still shows on top of the black box in any capture.
- The exam covers itself when the tab or app loses focus, and blocks copy, right-click and print.
- The correct answers never leave the server; scoring happens in `/api/exam/finish`.

## Known limits

- The question text and keys reach the browser (needed to draw and encrypt on the device),
  so someone with developer tools on a laptop can read them. Phone protection is unaffected.
- A second phone's camera can still photograph the screen. The watermark helps trace leaks.
- Sessions are kept in memory: move them to your database or Redis before going live.

## Files

| File | What it does |
|---|---|
| `public/secure-video.js` | WebCodecs H.264 encode, CENC/CBCS encryption, fMP4 boxes |
| `public/eme.js` | Picks Widevine, PlayReady or ClearKey; one key session per exam; plays segments |
| `public/render.js` | Draws a question onto a canvas |
| `public/app.js` | Exam flow, preloading, timings, watermark, focus guard |
| `server.js` | Exam API, ClearKey licence (test mode), scoring |
| `drm/axinom.js` | Signs the hardware-only licence token for Axinom |
| `data/exam.json` | Sample questions with answers (server side only) |
| `demo/canvas-split.html` | The earlier split-frame canvas demo (fallback idea) |
