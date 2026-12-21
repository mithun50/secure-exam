// check.js — lists what this browser supports, to find out why the exam fails on a device.
const $ = id => document.getElementById(id);
const rows = [];
const add = (name, ok, detail = '') => {
  rows.push([name, ok, detail]);
  const tr = document.createElement('tr'), a = document.createElement('td'), b = document.createElement('td');
  a.textContent = name;
  const s = document.createElement('span'); s.className = ok === true ? 'ok' : ok === false ? 'no' : ''; s.textContent = ok === true ? 'Yes' : ok === false ? 'No' : '';
  b.append(s, document.createTextNode(detail ? ` ${detail}` : ''));
  tr.append(a, b); $('rows').append(tr);
};
const tryAccess = async (ks, robustness, scheme, codec = 'avc1.42e01e') => {
  try {
    await navigator.requestMediaKeySystemAccess(ks, [{
      initDataTypes: ['cenc', 'keyids'],
      videoCapabilities: [{ contentType: `video/mp4; codecs="${codec}"`, robustness, encryptionScheme: scheme }],
      distinctiveIdentifier: 'optional', persistentState: 'optional', sessionTypes: ['temporary']
    }]);
    return true;
  } catch (e) { return `${e.name}` }
};

(async () => {
  const ua = navigator.userAgent;
  const android = /Android (\d+(\.\d+)?)/.exec(ua)?.[1], chrome = /Chrome\/(\d+)/.exec(ua)?.[1];
  const inApp = /; wv\)|FBAN|FBAV|Instagram|Line\/|WhatsApp|Telegram|Snapchat|MicroMessenger/.test(ua);
  add('Browser', null, ua);
  if (android) add('Android version', null, android);
  if (chrome) add('Chrome version', null, chrome);
  add('In-app browser / WebView', inApp ? false : true, inApp ? '(DRM is usually blocked here: open the link in Chrome)' : 'no');
  add('Secure connection (HTTPS)', window.isSecureContext);
  add('Encrypted Media Extensions', !!navigator.requestMediaKeySystemAccess);
  add('Media Source Extensions', !!window.MediaSource);
  let enc = false;
  if ('VideoEncoder' in window) {
    for (const codec of ['avc1.640028', 'avc1.4d0028', 'avc1.42e028', 'avc1.42e01f']) {
      try { if ((await VideoEncoder.isConfigSupported({ codec, width: 960, height: 720, bitrate: 8e6, framerate: 1, avc: { format: 'avc' } })).supported) { enc = codec; break } } catch { }
    }
  }
  add('H.264 video encoder (WebCodecs)', !!enc, enc || ('VideoEncoder' in window ? 'no H.264 encoder' : 'WebCodecs missing (browser too old?)'));

  const results = {};
  if (navigator.requestMediaKeySystemAccess) {
    const tests = [
      ['Widevine', 'com.widevine.alpha', ['HW_SECURE_ALL', 'HW_SECURE_DECODE', 'HW_SECURE_CRYPTO', 'SW_SECURE_DECODE', 'SW_SECURE_CRYPTO']],
      ['PlayReady', 'com.microsoft.playready.recommendation', ['3000', '2000']],
      ['FairPlay', 'com.apple.fps', ['']],
      ['ClearKey', 'org.w3.clearkey', ['']]
    ];
    for (const [label, ks, levels] of tests) for (const lv of levels) for (const scheme of ['cenc', 'cbcs']) {
      const r = await tryAccess(ks, lv, scheme);
      results[`${label} ${lv} ${scheme}`] = r === true;
      add(`${label}${lv ? ' ' + lv : ''} (${scheme})`, r === true, r === true ? '' : r);
    }
  }
  const hw = ['HW_SECURE_ALL', 'HW_SECURE_DECODE'].some(l => results[`Widevine ${l} cenc`]) || results['PlayReady 3000 cenc'];
  const verdict = !window.isSecureContext ? 'No: open the exam over https.'
    : hw && enc ? 'Yes: this device can hide questions from screenshots (hardware DRM).'
      : 'Partly: this device has no hardware DRM, so the exam will use basic protection (screenshots are not blocked, only scrambled).';
  $('verdict').textContent = verdict;
  const tips = [];
  if (inApp) tips.push('Open the link in Chrome instead of this app\'s built-in browser.');
  if (!hw && android) tips.push('In Chrome: Settings → Site settings → Protected content → allow. Don\'t use incognito.');
  if (!hw && android && !results['Widevine SW_SECURE_CRYPTO cenc']) tips.push('Widevine is not available at all: the phone may be rooted, have an unlocked bootloader, or need a system update.');
  if (!hw && android && results['Widevine SW_SECURE_CRYPTO cenc']) tips.push('This phone has only software Widevine (L3), common on budget or uncertified phones.');
  if (!enc) tips.push('The browser cannot encode video: update Chrome, or the exam will use basic protection.');
  if (/iPhone|iPad/.test(ua)) tips.push('iPhones and iPads support only Apple FairPlay, which this exam does not use yet, so they get basic protection.');
  $('advice').textContent = tips.join(' ');
  add('Verdict', null, verdict);
})();

$('copy').onclick = async () => {
  const text = rows.map(([n, ok, d]) => `${n}: ${ok === true ? 'yes' : ok === false ? 'no' : ''} ${d}`.trim()).join('\n');
  try { await navigator.clipboard.writeText(text); $('copy').textContent = 'Copied' } catch { $('copy').textContent = 'Select the table and copy it' }
};
