// YTM Radio: runs inside the YouTube Music page (injected by the player app at every page load).
// - taps the page's <video> element with the Web Audio API and sends the sound to the app (nothing reaches the speakers)
// - evens out the loudness between songs (leveler, on by default, can be switched off from the game)
// - reports the song (title / artist / album / playing / leveler on) once a second
// - exposes window.__ytmCmd(name) so the app can press next / previous / play-pause / start a mix / switch the leveler
// - exposes window.__ytmOpen(id) so the app can open a playlist (shuffled, repeating, without a page reload)
// Messages to the app go through window.ipc.postMessage(string):
//   "A:<base64 of interleaved little-endian 16-bit stereo PCM, 44.1 kHz>"   audio
//   "M:<json>"                                                               song info
//   "L:<text>"                                                               log line
(function () {
  'use strict';
  const post = (s) => {
    try { window.ipc.postMessage(s); } catch (e) { /* app not listening: ignore */ }
  };

  // While a song plays YouTube Music asks "Leave site?" (a beforeunload handler) before the page may reload, which
  // would hold up the mix reload with a dialog nobody sees in the game. This runs before the page's own scripts, so
  // their beforeunload handlers are simply never registered. (The app window closes through the app, not the page.)
  // It runs in EVERY frame, before the checks below: the browser asks each frame of the page (embedded frames
  // too) whether it may be left, and one frame that says no is enough to show the dialog.
  let unloadPatch = 'not applied';
  let unloadBlocked = 0;
  try {
    const realAdd = EventTarget.prototype.addEventListener;
    EventTarget.prototype.addEventListener = function (type, listener, options) {
      if (type === 'beforeunload') { unloadBlocked++; return undefined; }
      return realAdd.call(this, type, listener, options);
    };
    Object.defineProperty(window, 'onbeforeunload', {
      get: () => null,
      set: (v) => { if (v) unloadBlocked++; },
      configurable: true,
    });
    unloadPatch = 'active';
  } catch (e) {
    unloadPatch = 'failed: ' + e; // the dialog may appear, nothing else breaks
  }

  if (window.top !== window.self) {
    // An embedded frame: nothing else to do here, but say what its patch did (shows up in the log).
    setTimeout(() => {
      post('L:frame ' + location.hostname + ': beforeunload patch ' + unloadPatch + ', ' + unloadBlocked + ' handler(s) blocked');
    }, 4000);
    return;
  }
  if (!/(^|\.)music\.youtube\.com$/.test(location.hostname)) return;
  if (window.__ytmRadioLoaded) return;
  window.__ytmRadioLoaded = true;

  // ------------------------------------------------------------ loudness leveler
  // Songs on YouTube Music differ a lot in loudness. The leveler measures how loud the music is (RMS, followed
  // slowly) and moves one gain towards the level LEVEL_TARGET_RMS, so every song lands at about the same loudness.
  // A soft limiter keeps boosted peaks from clipping. Tune the numbers here.
  const LEVEL_TARGET_RMS = 0.126;  // about -18 dBFS: what every song is brought to
  const LEVEL_MIN_GAIN = 0.35;     // loudest songs are turned down at most this far (about -9 dB)
  const LEVEL_MAX_GAIN = 3.0;      // quietest songs are turned up at most this far (about +9.5 dB)
  const LEVEL_RISE_SECS = 0.5;     // the measured loudness follows a louder song this fast...
  const LEVEL_FALL_SECS = 3;       // ...and a quieter one this slowly (so a short quiet part is not boosted)
  const LEVEL_DOWN_SECS = 0.3;     // the gain goes DOWN this fast (a loud song must not blast)...
  const LEVEL_UP_SECS = 4;         // ...and UP this slowly (no pumping)
  const LEVEL_GATE_RMS = 0.003;    // blocks quieter than this (about -50 dBFS) are gaps: they do not change anything
  const LIMIT_KNEE = 0.9;          // above this level samples are rounded off towards 1.0

  function softLimit(x) {
    const a = Math.abs(x);
    if (a <= LIMIT_KNEE) return x;
    const over = (a - LIMIT_KNEE) / (1 - LIMIT_KNEE);
    const y = LIMIT_KNEE + (1 - LIMIT_KNEE) * Math.tanh(over);
    return x < 0 ? -y : y;
  }

  function makeLeveler(sampleRate) {
    let ms = LEVEL_TARGET_RMS * LEVEL_TARGET_RMS; // smoothed mean square of the music
    let gain = 1;
    return {
      gain: () => gain,
      // Levels one block in place (left / right Float32Array of the same length).
      process(l, r) {
        const n = l.length;
        const dt = n / sampleRate;
        let sum = 0;
        for (let i = 0; i < n; i++) sum += l[i] * l[i] + r[i] * r[i];
        const blockMs = sum / (2 * n);
        if (Math.sqrt(blockMs) > LEVEL_GATE_RMS) {
          const secs = blockMs > ms ? LEVEL_RISE_SECS : LEVEL_FALL_SECS;
          ms += (blockMs - ms) * (1 - Math.exp(-dt / secs));
        }
        const wanted = Math.min(LEVEL_MAX_GAIN, Math.max(LEVEL_MIN_GAIN, LEVEL_TARGET_RMS / Math.sqrt(ms)));
        const tau = wanted < gain ? LEVEL_DOWN_SECS : LEVEL_UP_SECS;
        gain += (wanted - gain) * (1 - Math.exp(-dt / tau));
        for (let i = 0; i < n; i++) {
          l[i] = softLimit(l[i] * gain);
          r[i] = softLimit(r[i] * gain);
        }
      },
    };
  }
  window.__ytmMakeLeveler = makeLeveler; // also used by the offline test

  // The choice is kept in the page's own storage, so it survives restarts and page reloads (default: on).
  let levelOn = true;
  try { levelOn = localStorage.getItem('ytmRadioLevel') !== '0'; } catch (e) { /* storage unavailable: stay on */ }

  function setLevel(on) {
    levelOn = on;
    try { localStorage.setItem('ytmRadioLevel', on ? '1' : '0'); } catch (e) { /* ignore */ }
    post('L:loudness leveling ' + (on ? 'on' : 'off'));
  }

  // ------------------------------------------------------------ audio tap
  let ctx = null;
  let tapped = null;
  let leveler = null;

  function bytesToBase64(bytes) {
    let s = '';
    const CHUNK = 0x8000;
    for (let i = 0; i < bytes.length; i += CHUNK) {
      s += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
    }
    return btoa(s);
  }

  function tap(video) {
    tapped = video;
    ctx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 44100 });
    leveler = makeLeveler(ctx.sampleRate);
    const source = ctx.createMediaElementSource(video);
    // ScriptProcessor (deprecated but works everywhere, and needs no extra script file that the page's CSP could block).
    const proc = ctx.createScriptProcessor(4096, 2, 2);
    proc.onaudioprocess = (e) => {
      const input = e.inputBuffer;
      const left = input.getChannelData(0);
      const right = input.numberOfChannels > 1 ? input.getChannelData(1) : left;
      // Work on copies: the input buffers belong to the page's audio graph.
      const l = Float32Array.from(left);
      const r = Float32Array.from(right);
      if (levelOn) leveler.process(l, r);
      const n = l.length;
      const pcm = new Int16Array(n * 2);
      for (let i = 0; i < n; i++) {
        let a = l[i];
        let b = r[i];
        a = a > 1 ? 1 : a < -1 ? -1 : a;
        b = b > 1 ? 1 : b < -1 ? -1 : b;
        pcm[2 * i] = (a * 32767) | 0;
        pcm[2 * i + 1] = (b * 32767) | 0;
      }
      post('A:' + bytesToBase64(new Uint8Array(pcm.buffer)));
      // The output buffer is left as zeros: the speakers stay silent.
    };
    source.connect(proc);
    proc.connect(ctx.destination); // Chrome only runs a ScriptProcessor that is connected to the destination
    post('L:tapped the video element, audio context ' + ctx.sampleRate + ' Hz, state ' + ctx.state);
  }

  function resume() {
    if (ctx && ctx.state !== 'running') {
      ctx.resume().catch(() => {});
    }
  }
  ['click', 'keydown', 'pointerdown'].forEach((ev) => document.addEventListener(ev, resume, true));

  // After "start a mix" the page is reloaded; playback is started again once the video element is back.
  const AUTOPLAY_KEY = 'ytmRadioAutoplay';
  const AUTOPLAY_SECS = 20;

  function autoplayAfterReload(video) {
    let started = 0;
    try { started = Number(sessionStorage.getItem(AUTOPLAY_KEY)) || 0; } catch (e) { return; }
    if (!started) return;
    if (Date.now() - started > AUTOPLAY_SECS * 1000 || !video.paused) {
      try { sessionStorage.removeItem(AUTOPLAY_KEY); } catch (e) { /* ignore */ }
      return;
    }
    video.play().catch(() => {});
  }

  setInterval(() => {
    const video = document.querySelector('video');
    if (video && video !== tapped) {
      try {
        tap(video);
      } catch (e) {
        post('L:cannot tap the video element: ' + e);
        tapped = video; // do not retry every second on the same element
      }
    }
    if (video) autoplayAfterReload(video);
    resume();
  }, 1000);

  setInterval(() => {
    const md = navigator.mediaSession && navigator.mediaSession.metadata;
    const v = tapped || document.querySelector('video');
    let art = '';
    if (md && md.artwork && md.artwork.length) art = md.artwork[md.artwork.length - 1].src || '';
    post('M:' + JSON.stringify({
      t: md ? md.title || '' : '',
      a: md ? md.artist || '' : '',
      al: md ? md.album || '' : '',
      art: art,
      p: !!v && !v.paused && !v.ended,
      lv: levelOn,
      pl: opened,
    }));
  }, 1000);

  const click = (selector) => {
    const b = document.querySelector(selector);
    if (b) b.click();
    return !!b;
  };

  // "Start a mix": the same as "Start radio" on the song that is playing. YouTube Music's song mix is the playlist
  // "RDAMVM" + the video id; opening that watch address starts it. The page reloads, which is why autoplay is
  // remembered (sessionStorage) and played again after the reload.
  const VIDEO_ID = /^[A-Za-z0-9_-]{6,20}$/;

  // The id of the song that is playing. The address bar only has it ("watch?v=") while the now-playing screen is
  // open, so the player itself is asked first; the address and the queue are fallbacks. Returns { id, how } or null.
  function currentVideoId() {
    const tries = [
      ['player', () => document.getElementById('movie_player').getVideoData().video_id],
      ['address', () => new URLSearchParams(location.search).get('v')],
      ['queue', () => document.querySelector('ytmusic-player-queue-item[selected]').data.videoId],
    ];
    for (const [how, get] of tries) {
      try {
        const id = get();
        if (typeof id === 'string' && VIDEO_ID.test(id)) return { id, how };
      } catch (e) { /* this source is not available on this page: try the next */ }
    }
    return null;
  }

  function startMix() {
    const found = currentVideoId();
    if (!found) {
      post('L:mix: cannot find the id of the song that is playing (page ' + location.pathname + ', player ' +
        (document.getElementById('movie_player') ? 'found' : 'missing') + ')');
      return;
    }
    const id = found.id;
    post('L:mix: song id taken from the ' + found.how + '; beforeunload patch ' + unloadPatch + ', ' + unloadBlocked +
      ' page handler(s) blocked so far');
    try { sessionStorage.setItem(AUTOPLAY_KEY, String(Date.now())); } catch (e) { /* ignore */ }
    post('L:starting a mix from ' + id);
    location.assign('https://music.youtube.com/watch?v=' + id + '&list=RDAMVM' + id);
  }

  // ------------------------------------------------------------ open a playlist (asked for by the game)
  // Opens a playlist shuffled, through the page's own navigation, so the page does not reload (and cannot ask "Leave
  // site?"). The song is paused first. If the page's navigation is missing or does nothing, the page is reloaded on the
  // playlist's address instead, and the job is picked up again after the reload.
  const PLAYLIST_ID = /^[A-Za-z0-9_-]{10,64}$/;
  const OPEN_KEY = 'ytmRadioOpen';       // a job that is waiting for a page reload
  const OPENED_KEY = 'ytmRadioOpened';   // the last playlist that was opened with success
  const OPEN_TICK_MS = 250;
  const OPEN_NAV_MS = 7000;              // the page's own navigation gets this long before the reload is tried
  const OPEN_GIVE_UP_MS = 20000;
  const OPEN_SETTLE_MS = 3000;           // keep "repeat all" on this long: the page resets it with every new queue
  const SHUFFLE = 'wAEB8gECKAE%3D';      // what YouTube Music itself sends for "shuffle play"

  let opening = null;
  let opened = '';
  try { opened = sessionStorage.getItem(OPENED_KEY) || ''; } catch (e) { /* ignore */ }

  function setOpened(id) {
    opened = id;
    try { sessionStorage.setItem(OPENED_KEY, id); } catch (e) { /* ignore */ }
  }

  // The lists are short, and without this YouTube Music goes on with songs of its own choice when one ends.
  function repeatAll() {
    const bar = document.querySelector('ytmusic-player-bar');
    const button = bar && bar.querySelector('.repeat');
    const mode = bar && (bar.getAttribute('repeat-mode') || bar.repeatMode);
    if (button && mode && mode !== 'ALL') button.click();
  }

  function navigateTo(id) {
    const app = document.querySelector('ytmusic-app');
    const ctl = [app && app.polymerController, app && app.inst, app].find(
      (c) => c && typeof c.handleNavigationEndpoint === 'function');
    if (!ctl) return false;
    try {
      ctl.handleNavigationEndpoint({ watchPlaylistEndpoint: { playlistId: id, params: SHUFFLE } });
      return true;
    } catch (e) {
      post('L:open: the page refused to navigate: ' + e);
      return false;
    }
  }

  function reloadInto(job) {
    post('L:open: falling back to a page reload for ' + job.id);
    opening = null;
    try {
      sessionStorage.setItem(OPEN_KEY, JSON.stringify({ id: job.id, at: Date.now(), paused: job.paused }));
    } catch (e) { /* ignore: the playlist still opens, it just may not start by itself */ }
    location.assign('https://music.youtube.com/watch?list=' + job.id);
  }

  function follow(job) {
    if (opening !== job) return; // a newer request took over
    const waited = Date.now() - job.at;
    const video = document.querySelector('video');
    const there = new URLSearchParams(location.search).get('list') === job.id;
    if (there && !job.thereAt) job.thereAt = Date.now();

    if (!job.doneAt) {
      if (!there && !job.reloaded && waited > OPEN_NAV_MS) { reloadInto(job); return; }
      if (waited > OPEN_GIVE_UP_MS) {
        post('L:open: gave up on ' + job.id + ' (' + (there ? 'it does not start playing' : 'it does not open') + ')');
        opening = null;
        return;
      }
      if (there && video) {
        // Do not press play while the player still holds the old song (3 s: it may really be the same song).
        const now = currentVideoId();
        const fresh = (now && now.id !== job.from) || Date.now() - job.thereAt > 3000;
        if (fresh && video.paused && !job.paused) video.play().catch(() => {});
        if (fresh && (job.paused || (!video.paused && video.currentTime > 0))) {
          job.doneAt = Date.now();
          setOpened(job.id);
          post('L:open: ' + job.id + ' is on after ' + waited + ' ms' + (job.reloaded ? ' (page reload)' : ''));
        }
      }
    }
    // The game was paused while the playlist was loading: the page starts playing by itself, so stop it again.
    if (there && job.paused && video && !video.paused) video.pause();
    if (job.doneAt) {
      repeatAll();
      if (Date.now() - job.doneAt > OPEN_SETTLE_MS) { opening = null; return; }
    }
    setTimeout(() => follow(job), OPEN_TICK_MS);
  }

  window.__ytmOpen = function (id) {
    if (typeof id !== 'string' || !PLAYLIST_ID.test(id)) { post('L:open: not a playlist id'); return; }
    const video = document.querySelector('video');
    const now = currentVideoId();
    const job = { id, at: Date.now(), from: now ? now.id : '', paused: false, reloaded: false, thereAt: 0, doneAt: 0 };
    opening = job;
    setOpened('');
    post('L:open: ' + id);
    if (video && !video.paused) video.pause();
    if (navigateTo(id)) setTimeout(() => follow(job), OPEN_TICK_MS); else reloadInto(job);
  };

  // After a reload that reloadInto() asked for.
  try {
    const saved = JSON.parse(sessionStorage.getItem(OPEN_KEY) || 'null');
    sessionStorage.removeItem(OPEN_KEY);
    if (saved && PLAYLIST_ID.test(saved.id) && Date.now() - saved.at < OPEN_GIVE_UP_MS) {
      opening = { id: saved.id, at: Date.now(), from: '', paused: !!saved.paused, reloaded: true, thereAt: 0, doneAt: 0 };
      follow(opening);
    }
  } catch (e) { /* ignore */ }

  window.__ytmCmd = function (name) {
    const v = document.querySelector('video');
    switch (name) {
      case 'next':
        click('.next-button');
        break;
      case 'prev':
        click('.previous-button');
        break;
      case 'toggle':
        if (!click('#play-pause-button') && v) { if (v.paused) v.play(); else v.pause(); }
        break;
      case 'pause':
        if (opening) opening.paused = true;
        if (v && !v.paused) v.pause();
        break;
      case 'play':
        if (opening) opening.paused = false;
        if (v && v.paused) v.play();
        break;
      case 'mix':
        startMix();
        break;
      case 'levelon':
        setLevel(true);
        break;
      case 'leveloff':
        setLevel(false);
        break;
      default:
        post('L:unknown command ' + name);
    }
  };
})();
