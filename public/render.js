// render.js — draws one question and its options onto a canvas (never into the DOM).
const W = 960;        // video width; height grows with the text (kept a multiple of 16)
const MAX_H = 2160;   // stays within H.264 level 4.0 at this width; longer text is set smaller

// Wraps at spaces, keeps the author's line breaks, and breaks words that are too long.
function wrap(ctx, text, maxW) {
  const out = [];
  for (const para of String(text).split(/\r?\n/)) {
    let line = '';
    for (const word of para.split(/[ \t]+/).filter(Boolean)) {
      const next = line ? line + ' ' + word : word;
      if (ctx.measureText(next).width <= maxW) { line = next; continue }
      if (line) out.push(line);
      line = '';
      let rest = Array.from(word); // code points, so emoji and other pairs are never split
      while (rest.length > 1 && ctx.measureText(rest.join('')).width > maxW) { // split a long word
        let n = 1; while (n < rest.length && ctx.measureText(rest.slice(0, n + 1).join('')).width <= maxW) n++;
        out.push(rest.slice(0, n).join('')); rest = rest.slice(n);
      }
      line = rest.join('');
    }
    out.push(line);
  }
  return out;
}

// maxH: tallest frame allowed (the app lowers it if the device's encoder can't make tall frames).
export function renderQuestion(q, index, total, { maxH = MAX_H, colors = { bg: '#ffffff', ink: '#111111', acc: '#ff4a1c' } } = {}) {
  const c = document.createElement('canvas'), ctx = c.getContext('2d');
  const font = '"Inter","Instrument Sans",system-ui,sans-serif';
  let scale = 1, L;
  for (let tries = 0; tries < 12; tries++, scale *= 0.85) {
    const pad = 48, qf = Math.round(54 * scale), of = Math.round(46 * scale), lf = Math.round(32 * scale);
    ctx.font = `700 ${qf}px ${font}`; const ql = wrap(ctx, q.text, W - pad * 2);
    ctx.font = `500 ${of}px ${font}`;
    const ol = q.options.map(o => wrap(ctx, o, W - pad * 2 - of * 1.6));
    const h = pad + lf * 2.2 + ql.length * qf * 1.25 + of * 0.8 + ol.reduce((a, l) => a + l.length * of * 1.3 + of * 0.55, 0) + pad;
    L = { pad, qf, of, lf, ql, ol, h: Math.max(400, Math.ceil(h / 16) * 16) };
    if (L.h <= maxH) break;
  }
  if (L.h > maxH) throw new Error(`Question ${index + 1} is too long to show. Shorten its text.`);
  const { pad, qf, of, lf, ql, ol } = L;
  c.width = W; c.height = L.h;
  ctx.fillStyle = colors.bg; ctx.fillRect(0, 0, W, L.h);
  ctx.textBaseline = 'top';
  ctx.fillStyle = colors.acc; ctx.font = `700 ${lf}px ${font}`;
  ctx.fillText(`Question ${index + 1} of ${total}`, pad, pad);
  let y = pad + lf * 2.2;
  ctx.fillStyle = colors.ink; ctx.font = `700 ${qf}px ${font}`;
  for (const l of ql) { ctx.fillText(l, pad, y); y += qf * 1.25 }
  y += of * 0.8;
  ol.forEach((lines, i) => {
    ctx.fillStyle = colors.acc; ctx.font = `700 ${of}px ${font}`;
    ctx.fillText(String.fromCharCode(65 + i), pad, y);
    ctx.fillStyle = colors.ink; ctx.font = `500 ${of}px ${font}`;
    for (const l of lines) { ctx.fillText(l, pad + of * 1.6, y); y += of * 1.3 }
    y += of * 0.55;
  });
  return c;
}
