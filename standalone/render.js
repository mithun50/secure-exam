// render.js — draws one question and its options onto a canvas (never into the DOM).
const W = 960; // video width; height grows with the text (kept even for H.264)

function wrap(ctx, text, maxW) {
  const out = []; let line = '';
  for (const word of String(text).split(/\s+/)) {
    const next = line ? line + ' ' + word : word;
    if (ctx.measureText(next).width > maxW && line) { out.push(line); line = word } else line = next;
  }
  out.push(line); return out;
}

export function renderQuestion(q, index, total, colors = { bg: '#ffffff', ink: '#111111', mute: '#6b625e', acc: '#ff4a1c' }) {
  const c = document.createElement('canvas'), ctx = c.getContext('2d');
  const pad = 48, qf = 54, of = 46, font = '"Inter","Instrument Sans",system-ui,sans-serif';
  ctx.font = `700 ${qf}px ${font}`; const ql = wrap(ctx, q.text, W - pad * 2);
  ctx.font = `500 ${of}px ${font}`;
  const ol = q.options.map((o, i) => wrap(ctx, o, W - pad * 2 - 70));
  let h = pad + 40 + 30 + ql.length * qf * 1.25 + 36 + ol.reduce((a, l) => a + l.length * of * 1.3 + 26, 0) + pad;
  h = Math.max(400, Math.ceil(h / 16) * 16);
  c.width = W; c.height = h;
  ctx.fillStyle = colors.bg; ctx.fillRect(0, 0, W, h);
  ctx.textBaseline = 'top';
  ctx.fillStyle = colors.acc; ctx.font = `700 32px ${font}`;
  ctx.fillText(`Question ${index + 1} of ${total}`, pad, pad);
  let y = pad + 70;
  ctx.fillStyle = colors.ink; ctx.font = `700 ${qf}px ${font}`;
  for (const l of ql) { ctx.fillText(l, pad, y); y += qf * 1.25 }
  y += 36;
  ol.forEach((lines, i) => {
    ctx.fillStyle = colors.acc; ctx.font = `700 ${of}px ${font}`;
    ctx.fillText(String.fromCharCode(65 + i), pad, y);
    ctx.fillStyle = colors.ink; ctx.font = `500 ${of}px ${font}`;
    for (const l of lines) { ctx.fillText(l, pad + 70, y); y += of * 1.3 }
    y += 26;
  });
  return c;
}
