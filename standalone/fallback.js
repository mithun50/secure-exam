// fallback.js — question display for devices WITHOUT hardware DRM (iPhone, old Android,
// L3-only phones, in-app browsers, Firefox, ...). A screenshot can't be blocked there, so
// make it useless instead: the text's pixels are split at random between 2-3 frames, each
// with matching noise, and the frames alternate every screen refresh. The eye blends them
// into readable text; a screenshot or Circle to Search captures one frame with only part
// of the text, mixed with noise.
const BLOCK = 2; // split in 2x2 pixel blocks so each frame stays crisp

export class SplitFrameStage {
  constructor(canvas, { slices = 2 } = {}) {
    this.canvas = canvas; this.ctx = canvas.getContext('2d'); this.slices = slices;
    this.frames = []; this.i = 0; this.running = false;
    this.tick = () => {
      if (!this.running) return;
      if (this.frames.length && !this.paused) { this.i = (this.i + 1) % this.frames.length; this.ctx.drawImage(this.frames[this.i], 0, 0) }
      requestAnimationFrame(this.tick);
    };
  }

  // src: the question drawn on a canvas (white background, dark text).
  show(src) {
    const t0 = performance.now();
    const W = src.width, H = src.height, n = this.slices;
    const px = src.getContext('2d').getImageData(0, 0, W, H).data;
    const outs = Array.from({ length: n }, () => new ImageData(W, H));
    let ink = 0;
    for (let i = 0; i < px.length; i += 4) if (px[i] + px[i + 1] + px[i + 2] < 600) ink++;
    const noise = Math.min(0.2, ink / (W * H) / n); // as many noise dots as text dots per frame
    const seed = crypto.getRandomValues(new Uint32Array(1))[0];
    const owner = (bx, by) => { let h = (bx * 374761393 + by * 668265263 + seed) | 0; h = Math.imul(h ^ (h >>> 13), 1274126177); return ((h ^ (h >>> 16)) >>> 0) % n };
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const p = (y * W + x) * 4, isInk = px[p] + px[p + 1] + px[p + 2] < 600, own = owner(x / BLOCK | 0, y / BLOCK | 0);
      for (let f = 0; f < n; f++) {
        const d = outs[f].data; let r = 255, g = 255, b = 255;
        if (isInk && f === own) { r = px[p]; g = px[p + 1]; b = px[p + 2] }
        else if (!isInk && Math.random() < noise) { r = g = b = 70 }
        d[p] = r; d[p + 1] = g; d[p + 2] = b; d[p + 3] = 255;
      }
    }
    this.canvas.width = W; this.canvas.height = H;
    this.frames = outs.map(im => { const c = document.createElement('canvas'); c.width = W; c.height = H; c.getContext('2d').putImageData(im, 0, 0); return c });
    this.ctx.drawImage(this.frames[0], 0, 0);
    if (!this.running) { this.running = true; requestAnimationFrame(this.tick) }
    return { ms: performance.now() - t0 };
  }

  pause(v) { this.paused = v; if (v) { this.ctx.fillStyle = '#fff'; this.ctx.fillRect(0, 0, this.canvas.width, this.canvas.height) } }
  stop() { this.running = false; this.frames = [] }
}
