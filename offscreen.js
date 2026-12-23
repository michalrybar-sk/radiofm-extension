var STREAM_HQ    = 'http://live.stvr.sk:8000/FM_256.mp3';
var STREAM_LQ    = 'https://icecast.stv.livebox.sk/fm_128.mp3';
var PLAYLIST_URL = 'https://fm.stvr.sk/json/snippet/radio_playlist.json?channel=2';
var PLAYER_URL   = 'https://fm.stvr.sk/player';
var GENRE_URL    = 'https://fm.stvr.sk/json/snippet/broadcast_right.json?channel=2&target=snippet-broadcast-2-right';

var audio       = null;
var isPlaying   = false;
var isBuffering = false;
var params      = new URLSearchParams(location.search);   // počiatočný stav od background.js
var volume      = params.has('volume') ? +params.get('volume') : 1.0;
var muted       = params.get('muted') === '1';
var playlist    = [];
var icyTrack    = '';
var genre       = '';
var genreTime   = '';
var quality     = '';   // '256 kbps MP3' or '128 kbps MP3'
var pollTimer   = null;
var icyAbort    = null;
var retryTimer    = null;
var fallbackTimer = null;

// ── Preload logo as base64 for MediaSession artwork ──────────────────────────
var logoDataUrl = '';
(function() {
  var img = new Image();
  var canvas = document.createElement('canvas');
  img.onload = function() {
    canvas.width = img.width; canvas.height = img.height;
    canvas.getContext('2d').drawImage(img, 0, 0);
    logoDataUrl = canvas.toDataURL('image/png');
  };
  img.src = chrome.runtime.getURL('icons/logo_full.png');
})();

// ── Pre-connect to both servers on load ───────────────────────────────────────
(function() {
  [STREAM_HQ, STREAM_LQ].forEach(function(url) {
    var ctrl = new AbortController();
    fetch(url, { cache: 'no-store', signal: ctrl.signal }).catch(function() {});
    setTimeout(function() { ctrl.abort(); }, 500);
  });
})();

// ── Helpers ───────────────────────────────────────────────────────────────────

function state() {
  var track = icyTrack || (playlist[0] ? playlist[0].artist + ' \u2013 ' + playlist[0].song : '');
  return { isPlaying, isBuffering, volume, muted, genre, genreTime, track, playlist, quality, archiveUrl: archiveOrigUrl, archiveTitle, archiveTime, archiveDuration, cast: castInfo() };
}

function send(type) {
  chrome.runtime.sendMessage(Object.assign(state(), { type, from: 'offscreen' }),
    function() { void chrome.runtime.lastError; });
}

function dec(s) {
  return (s || '').replace(/&amp;/g,'&').replace(/&lt;/g,'<').replace(/&gt;/g,'>')
    .replace(/&quot;/g,'"').replace(/&#39;/g,"'").replace(/&nbsp;/g,' ').trim();
}

// ── Audio ─────────────────────────────────────────────────────────────────────

function createAudio(url) {
  var a = new Audio();
  a.volume = volume;
  a.muted = muted;
  // a !== audio: neskorá udalosť prehrávača, ktorý už nahradil iný
  a.addEventListener('playing', function() {
    if (a !== audio) return;
    isPlaying = true; isBuffering = false;
    updateMediaSession(icyTrack || 'Rádio_FM');
    send('STATE');
    startIcy(url);
    fetchGenre();
    startPolling();
  });
  a.addEventListener('waiting',  function() { if (a !== audio) return; isBuffering = true;  send('STATE'); });
  a.addEventListener('canplay',  function() { if (a !== audio) return; isBuffering = false; send('STATE'); });
  // pauza multimediálnou klávesou prichádza len ako udalosť 'pause'; pri chybe rieši opätovné pripojenie fail()
  a.addEventListener('pause',    function() { if (a === audio && a.paused && !a.error && (isPlaying || isBuffering)) stop(); });
  return a;
}

// Úplné uvoľnenie, aby starý prehrávač nemohla obnoviť multimediálna klávesa popri novom
function releaseAudio(a) {
  try { a.pause(); a.removeAttribute('src'); a.load(); } catch(e) {}
}

// Pri audio.src = url začne Chrome hrať až po 7 až 10 s, kým si nazbiera zásobu. Cez MediaSource hrá hneď.
var fastLive = !!window.MediaSource && MediaSource.isTypeSupported('audio/mpeg');

function liveSrc(a, url, fail) {
  if (!fastLive) return url;
  var media = new MediaSource();
  var ctrl = new AbortController();
  var src = URL.createObjectURL(media);
  a.addEventListener('error', function() { if (a.src === src && a.error && a.error.code >= 3) fastLive = false; });   // nedá sa dekódovať: ďalej už priamo
  media.addEventListener('sourceclose', function() { ctrl.abort(); });   // stop() alebo releaseAudio()
  media.addEventListener('sourceopen', async function() {
    URL.revokeObjectURL(src);
    try {
      var buffer = media.addSourceBuffer('audio/mpeg');
      var r = await fetch(url, { cache: 'no-store', signal: ctrl.signal }).catch(function(e) {
        if (!ctrl.signal.aborted && navigator.onLine) fastLive = false;   // fetch môže byť zakázaný (obmedzený prístup k webom), priame prehrávanie nie
        throw e;
      });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      var reader = r.body.getReader();
      for (;;) {
        var x = await reader.read();
        if (x.done) throw new Error('end');
        var done = new Promise(function(res) { buffer.addEventListener('updateend', res, { once: true }); });
        buffer.appendBuffer(x.value);   // staré dáta pri plnom zásobníku vyhodí Chrome sám
        await done;
      }
    } catch(e) { ctrl.abort(); fail(); }
  }, { once: true });
  return src;
}

function tryPlay(url, isRetry) {
  if (audio) releaseAudio(audio);
  var a = audio = createAudio(url);
  audio.preload = 'none';
  audio.src = liveSrc(a, url, fail);

  // Timeout fallback: ak audio do 8s nevydá 'playing' event, skús LQ
  clearTimeout(fallbackTimer);
  if (!isRetry) {
    fallbackTimer = setTimeout(function() {
      if (!isPlaying && !isStopped()) tryPlay(STREAM_LQ, true);
    }, 8000);
  }

  // Zruš timer keď sa stream spustí
  audio.addEventListener('playing', function() {
    if (a !== audio) return;
    clearTimeout(fallbackTimer);
    quality = (url === STREAM_HQ) ? '256 kbps MP3' : '128 kbps MP3';
  }, { once: true });

  // Jedno zlyhanie ohlási error event aj play(). HQ hneď vystrieda LQ, až po zlyhaní LQ sa o 5 s skúsi znova HQ.
  function fail() {
    if (a !== audio || isStopped()) return;
    clearTimeout(fallbackTimer);
    clearTimeout(retryTimer);
    isPlaying = false; isBuffering = true;
    send('STATE');
    if (!isRetry) tryPlay(STREAM_LQ, true);
    else retryTimer = setTimeout(play, 5000);
  }
  audio.addEventListener('error', fail);
  audio.play().catch(fail);
}

function updateMediaSession(title) {
  if (!('mediaSession' in navigator)) return;
  var track = title || (playlist[0] ? playlist[0].artist + ' – ' + playlist[0].song : 'Rádio_FM');
  navigator.mediaSession.metadata = new MediaMetadata({
    title: track,
    artist: 'Rádio_FM',
    artwork: logoDataUrl ? [{ src: logoDataUrl, sizes: '512x512', type: 'image/png' }] : []
  });
  navigator.mediaSession.playbackState = 'playing';
}

function isStopped() {
  // Returns true if user has explicitly stopped - audio has no src
  return !audio || audio.src === '' || audio.src === window.location.href;
}

function play() {
  clearTimeout(retryTimer);
  clearTimeout(fallbackTimer);
  if (quality === 'ARCHÍV') sendProgress({ save: true });   // pozícia sa uloží skôr, než ju prebije live
  clearInterval(archiveTimer);
  archiveTimer = null;
  castError = '';
  if (castOn()) { castPlay(true); return; }
  archivePlayId++;          // invalidate all pending archive audio callbacks
  icyTrack = '';
  quality = '';
  isPlaying = false; isBuffering = true;
  send('STATE');
  tryPlay(STREAM_HQ, false);
}

function stop() {
  if (quality === 'ARCHÍV') { pauseArchive(); return; }
  if (castOn()) { dropLocal(); castHalt(); }
  clearTimeout(retryTimer);
  clearTimeout(fallbackTimer);
  clearInterval(archiveTimer);
  archiveTimer = null;
  archivePlayId++;          // invalidate all pending archive audio callbacks
  stopIcy();
  if (audio) { try { audio.pause(); } catch(e) {} audio.src = ''; }
  isPlaying = false; isBuffering = false;
  icyTrack = ''; quality = ''; genreTime = '';
  if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'none';
  send('STATE');
}

// ── ICY metadata ──────────────────────────────────────────────────────────────

function startIcy(streamUrl) {
  stopIcy();
  icyAbort = new AbortController();
  var ctrl = icyAbort;

  fetch(streamUrl, { headers: { 'Icy-MetaData': '1' }, cache: 'no-store', signal: ctrl.signal })
  .then(function(r) {
    var metaint = parseInt(r.headers.get('icy-metaint') || '0', 10);
    if (!metaint) return;

    var reader = r.body.getReader();
    var buf = new Uint8Array(0);

    function eat(n) {
      return new Promise(function(res, rej) {
        (function pump() {
          if (ctrl.signal.aborted) { rej(new Error('abort')); return; }
          if (buf.length >= n) { res(buf.slice(0, n)); buf = buf.slice(n); return; }
          reader.read().then(function(x) {
            if (x.done) { rej(new Error('end')); return; }
            var m = new Uint8Array(buf.length + x.value.length);
            m.set(buf); m.set(x.value, buf.length); buf = m; pump();
          }, rej);
        })();
      });
    }

    function loop() {
      if (ctrl.signal.aborted) return;
      eat(metaint)
        .then(function() { return eat(1); })
        .then(function(b) { var l = b[0] * 16; return l ? eat(l) : null; })
        .then(function(mb) {
          if (mb) {
            var m = new TextDecoder().decode(mb).match(/StreamTitle='(.*?)';/);
            if (m) {
              if (m[1].trim() && m[1].trim() !== icyTrack) {
                icyTrack = m[1].trim();
                updateMediaSession(icyTrack);
                send('STATE');
                if (playlist.length) send('PLAYLIST');
              }
            }
          }
          loop();
        })
        .catch(function() { if (!ctrl.signal.aborted && isPlaying) { setTimeout(function() { if (!ctrl.signal.aborted) startIcy(streamUrl); }, 5000); } });
    }
    loop();
  })
  .catch(function() {});
}

function stopIcy() {
  if (icyAbort) { icyAbort.abort(); icyAbort = null; }
}

// ── Playlist polling ──────────────────────────────────────────────────────────

var genreScheduled = false;

function scheduleGenre() {
  if (genreScheduled) return;   // prevent duplicate timers
  genreScheduled = true;
  var now = new Date();
  var ms = now.getSeconds() * 1000 + now.getMilliseconds();
  var minInCycle = now.getMinutes() % 5;
  var msUntilNext = ((5 - minInCycle) * 60 * 1000) - ms + 20000;
  if (minInCycle === 0 && now.getSeconds() < 20) {
    msUntilNext = (20 - now.getSeconds()) * 1000 - now.getMilliseconds();
  }
  setTimeout(function() {
    genreScheduled = false;
    fetchGenre();
    scheduleGenre();
  }, msUntilNext);
}

function startPolling() {
  // Switch to faster 30s interval when live stream is active
  clearInterval(pollTimer);
  fetchPlaylist();
  pollTimer = setInterval(pollPlaylist, 30000);
  scheduleGenre();
}

// Bez prehrávania a bez zariadenia dokument netreba (ani pri pozastavenom archíve): zavrie sa a background.js ho pri ďalšom príkaze
// vytvorí znova s epizódou a pozíciou z úložiska v URL
function pollPlaylist() {
  if (isPlaying || isBuffering || castState.status !== 'idle') fetchPlaylist();
  else window.close();
}

function fetchPlaylist() {
  fetch(PLAYLIST_URL, { cache: 'no-store' })
    .then(function(r) { return r.ok ? r.json() : Promise.reject(); })
    .then(function(d) {
      var html = (d.snippets || {})['snippet-playlist'] || '';
      var items = [];
      new DOMParser().parseFromString(html, 'text/html').querySelectorAll('li.list').forEach(function(li) {
        function text(sel) { var el = li.querySelector(sel); return el ? el.textContent.trim() : ''; }
        var a = text('.title'), s = text('.song');
        if ((a || s) && items.length < 8) items.push({ time: text('.programmeTime'), artist: a, song: s });
      });
      if (items.length) {
        playlist = items;
        if (!icyTrack && isPlaying) updateMediaSession('');
        send('PLAYLIST');
      }
    })
    .catch(function() {});
}

function fetchGenre() {
  fetch(GENRE_URL, { cache: 'no-store' })
    .then(function(r) { return r.ok ? r.json() : Promise.reject(); })
    .then(function(d) {
      var html = (d.snippets || {})['snippet-broadcast-2-right'] || '';
      var mt = html.match(/<strong class="time--start">([^<]+)<\/strong>/);
      var mg = html.match(/<span>([^<]+)<\/span>\s*<\/span>/);
      if (mg) {
        var g = dec(mg[1]);
        var t = mt ? dec(mt[1]) : '';
        if (g !== genre || t !== genreTime) { genre = g; genreTime = t; send('GENRE'); }
      }
    })
    .catch(function() {
      fetch(PLAYER_URL, { cache: 'no-store' })
        .then(function(r) { return r.ok ? r.text() : Promise.reject(); })
        .then(function(html) {
          var m = html.match(/class="[^"]*genre[^"]*animate[^"]*"[^>]*>[^<]*<span>([^<]+)<\/span>/);
          if (m) { var g = dec(m[1]); if (g !== genre) { genre = g; send('GENRE'); } }
        }).catch(function() {});
    });
}

// ── Archive playback ─────────────────────────────────────────────────────────

// quality 'ARCHÍV' = v prehrávači `audio` je archív (hrá, načítava alebo je pozastavený);
// archiveOrigUrl neprázdne = epizóda je načítaná, aj keď práve hrá live; nový dokument ju má z URL, ale quality zostáva prázdna
var archiveTitle = params.get('archiveTitle') || '';
var archiveTimer = null;
var archiveOrigUrl = params.get('archiveUrl') || '';
var archiveTime = Math.max(0, +params.get('archiveTime')) || 0;
var archiveDuration = Math.max(0, +params.get('archiveDuration')) || 0;
var archivePlayId = 0;  // version counter – invalidates stale audio event handlers

function syncArchive() {
  if (castOut()) {
    // pri IDLE zariadenie pozíciu nehlási, platí posledná z časovača
    if (quality !== 'ARCHÍV' || castState.url !== archiveOrigUrl || !/^(PLAYING|PAUSED|BUFFERING)$/.test(castState.player)) return;
    archiveTime = castState.time + (castState.player === 'PLAYING' ? (Date.now() - castState.timeAt) / 1000 : 0);
    if (castState.duration) { archiveDuration = castState.duration; archiveTime = Math.min(archiveTime, archiveDuration); }
    return;
  }
  if (quality !== 'ARCHÍV' || !audio || !(audio.readyState > 0)) return;
  archiveTime = audio.currentTime;
  if (isFinite(audio.duration)) archiveDuration = audio.duration;
}

function sendProgress(extra) {
  syncArchive();
  chrome.runtime.sendMessage(Object.assign({
    type: 'ARCHIVE_PROGRESS', from: 'offscreen',
    archiveUrl: archiveOrigUrl, archiveTitle, archiveTime, archiveDuration
  }, extra), function() { void chrome.runtime.lastError; });
}

function pauseArchive() {
  if (quality !== 'ARCHÍV') return;
  clearInterval(archiveTimer);
  archiveTimer = null;
  isPlaying = false; isBuffering = false;
  if (audio) { try { audio.pause(); } catch(e) {} }
  if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'paused';
  sendProgress({ save: true });
  if (castOn()) { dropLocal(); castHalt(true); }
  send('STATE');
}

function resumeArchive() {
  if (!archiveOrigUrl) return;
  if (quality === 'ARCHÍV' && (isPlaying || isBuffering)) return;
  if (castOn() && castState.url === archiveOrigUrl && castState.player === 'PAUSED') {
    isBuffering = true;
    send('STATE');
    caster.play().catch(castSync);
  } else if (quality === 'ARCHÍV' && audio && !audio.error && !castOn()) {
    var myPlayId = archivePlayId;
    isBuffering = true;
    send('STATE');
    audio.play().catch(function() { if (myPlayId !== archivePlayId || !audio.paused) return; isPlaying = false; isBuffering = false; send('STATE'); });
  } else loadArchive();
}

function playArchive(url, title, time, duration) {
  if (url === archiveOrigUrl) { resumeArchive(); return; }
  if (quality === 'ARCHÍV' && archiveOrigUrl) sendProgress({ save: true });
  archiveOrigUrl = url;
  archiveTitle = title || '';
  archiveTime = (typeof time === 'number' && isFinite(time) && time > 0) ? time : 0;
  archiveDuration = (typeof duration === 'number' && isFinite(duration) && duration > 0) ? duration : 0;
  loadArchive();
}

function loadArchive() {
  castError = '';
  if (castOn()) { castPlay(false); return; }
  clearTimeout(retryTimer);
  clearTimeout(fallbackTimer);
  stopIcy();
  clearInterval(archiveTimer);
  archiveTimer = null;
  archivePlayId++;
  var myPlayId = archivePlayId;   // capture current version – all closures check this
  if (audio) releaseAudio(audio);
  icyTrack = archiveTitle;
  isPlaying = false; isBuffering = true;
  quality = 'ARCHÍV';
  send('STATE');
  audio = new Audio();
  audio.volume = volume;
  audio.muted = muted;
  audio.preload = 'none';
  audio.src = archiveOrigUrl;
  if (archiveTime > 0) audio.currentTime = archiveTime;
  audio.addEventListener('playing', function() {
    if (myPlayId !== archivePlayId || audio.paused) return;   // stale event – already switched away or paused
    isPlaying = true; isBuffering = false; updateMediaSession(archiveTitle); send('STATE');
    clearInterval(archiveTimer);
    archiveTimer = setInterval(function() {
      if (myPlayId !== archivePlayId) { clearInterval(archiveTimer); archiveTimer = null; return; }
      if (!audio || audio.paused) return;
      sendProgress();
    }, 1000);
  });
  audio.addEventListener('waiting',  function() { if (myPlayId !== archivePlayId || audio.paused) return; isBuffering = true;  send('STATE'); });
  audio.addEventListener('canplay',  function() { if (myPlayId !== archivePlayId) return; isBuffering = false; send('STATE'); });
  // pauza multimediálnou klávesou prichádza len ako udalosť 'pause'
  audio.addEventListener('pause',    function() {
    if (myPlayId !== archivePlayId || audio.ended || !audio.paused || !(isPlaying || isBuffering)) return;
    pauseArchive();
  });
  audio.addEventListener('error',    function() {
    if (myPlayId !== archivePlayId) return;
    clearInterval(archiveTimer); archiveTimer = null;
    isPlaying = false; isBuffering = false; send('STATE');
  });
  audio.addEventListener('ended',    function() {
    if (myPlayId !== archivePlayId) return;
    archiveEnded();
  });
  // pri chybe play() ohlási skutočnú príčinu 'error'; ak sa medzitým pokračovalo, nič nerob
  audio.play().catch(function() { if (myPlayId !== archivePlayId || !audio.paused) return; isPlaying = false; isBuffering = false; send('STATE'); });
}

function archiveEnded() {
  sendProgress({ ended: true });
  clearInterval(archiveTimer); archiveTimer = null;
  isPlaying = false; isBuffering = false;
  archiveOrigUrl = ''; archiveTitle = ''; archiveTime = 0; archiveDuration = 0; icyTrack = ''; quality = '';
  if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'none';
  send('STATE');
}

// ── Cast ──────────────────────────────────────────────────────────────────────

// Kým je zariadenie pripojené, príkazy idú naň. Lokálny zvuk (audio) smie dohrávať len dovtedy, kým sa zariadenie rozozvučí.
var CAST_IMAGE  = 'https://fm.stvr.sk/apple-touch-icon.png';
var caster      = null;   // vzniká až pri prvom použití, pozri castJoin()
var castState   = { status: 'idle' };
var castSession = '';
var castSince   = 0;
var castLoading = '';     // čo zariadenie práve načítava: 'live', URL epizódy alebo ''
var castSlow    = false;  // načítava sa 128 kbps, zvuk začne asi o 30 s
var castError   = '';
var castHalting = 0;      // časovač, kým zariadenie po stope alebo pauze dobieha
var castReady   = Promise.resolve();   // splní sa po pokuse o pripojenie
var castVolume  = null;   // posledná hlasitosť, ktorá čaká na odoslanie
var castVolumeBusy = false;

function castOn()  { return castState.status === 'connected'; }
function castOut() { return castOn() && !audio && !castLoading; }   // čo hrá, určuje zariadenie

function castInfo() {
  return { status: castState.status, device: castState.device, volume: castState.volume, muted: castState.muted, loading: !!castLoading, slow: castSlow, halting: !!castHalting, error: castError };
}

// Zariadenia sa po štarte prehliadača hľadajú 3 až 8 s, preto má uložená relácia viac pokusov než práve spustená
function castJoin(session, attempts) {
  if (!caster) {
    caster = createCastSender({
      onChange: castChanged,
      onSession: function(id) {
        castSession = id;
        chrome.runtime.sendMessage({ type: 'CAST_SESSION', from: 'offscreen', session: id }, function() { void chrome.runtime.lastError; });
      }
    });
  }
  castSession = session;
  castError = '';
  castReady = caster.rejoin(session, attempts || 8).then(function(ok) {
    if (!ok) return false;
    if (isPlaying || isBuffering) {
      if (audio) { syncArchive(); castLoad(quality !== 'ARCHÍV'); }   // prenesie na zariadenie to, čo hrá tu
      else castSync();
    } else { dropLocal(); castSync(); }
    return true;
  });
  return castReady;
}

function castChanged(next) {
  var prev = castState;
  castState = next;
  if (prev.status !== 'connected' && next.status === 'connected') castSince = Date.now();
  if (prev.status === 'connected' && next.status === 'idle') {
    // spojenie padlo, no relácia na zariadení môže bežať ďalej
    if (castSession && Date.now() - castSince > 5000) { castJoin(castSession); return; }
    castEnded();
    return;
  }
  if (prev.status === 'connecting' && next.status === 'idle') { castEnded(); return; }
  if (castOut()) castSync();
  else send('STATE');
}

function castEnded() {
  castLoading = ''; castSlow = false;
  castHalted();
  if (!audio) {   // zvuk mal ísť zo zariadenia; tu sa sám nespustí
    clearInterval(archiveTimer); archiveTimer = null;
    isPlaying = false; isBuffering = false;
    if (quality === 'ARCHÍV') sendProgress({ save: true });
    else { quality = ''; icyTrack = ''; }
  }
  send('STATE');
}

// Prevezme stav zo zariadenia, aj keď ho zmenil niekto iný (ovládač TV, aplikácia Google Home)
function castSync() {
  var player = castState.player || '';
  var was = isPlaying;
  if (player && player.indexOf('IDLE') !== 0 && castState.url) {
    if (castState.url === STREAM_HQ || castState.url === STREAM_LQ) {
      quality = castState.url === STREAM_HQ ? '256 kbps MP3' : '128 kbps MP3';
      icyTrack = '';
    } else {
      if (castState.url !== archiveOrigUrl) { archiveOrigUrl = castState.url; archiveTitle = castState.title; archiveTime = 0; archiveDuration = 0; }
      quality = 'ARCHÍV';
      icyTrack = archiveTitle;
    }
  }
  if (!/^(PLAYING|BUFFERING|LOADING)$/.test(player)) castHalted();
  if (quality === 'ARCHÍV' && was && player === 'IDLE (FINISHED)') { archiveEnded(); return; }
  isPlaying   = !castHalting && (player === 'PLAYING' || player === 'BUFFERING');
  isBuffering = !castHalting && (player === 'BUFFERING' || player === 'LOADING');
  if (quality !== 'ARCHÍV') {
    if (!isPlaying && !isBuffering) quality = '';
  } else if (isPlaying) {
    if (!archiveTimer) archiveTimer = setInterval(sendProgress, 1000);
  } else {
    clearInterval(archiveTimer); archiveTimer = null;
    if (was) sendProgress({ save: true });
  }
  send('STATE');
}

function dropLocal() {
  clearTimeout(retryTimer);
  clearTimeout(fallbackTimer);
  clearInterval(archiveTimer);
  archiveTimer = null;
  archivePlayId++;
  stopIcy();
  var a = audio;
  audio = null;   // neskoré udalosti starého prehrávača sa už neberú do úvahy
  if (a) releaseAudio(a);
  if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'none';
}

// Zdroj zvolený používateľom počas castovania
function castPlay(live) {
  if (castLoading === (live ? 'live' : archiveOrigUrl)) {   // druhý LOAD by celé čakanie spustil odznova
    if (live && audio && !isPlaying) retryTimer = setTimeout(play, 5000);   // lokálny stream vypadol: ak zariadenie nezačne hrať, skúsi sa znova
    return;
  }
  dropLocal();
  quality = live ? '' : 'ARCHÍV';
  icyTrack = live ? '' : archiveTitle;
  isPlaying = false; isBuffering = true;
  castLoad(live);
}

function castLoad(live) {
  function load(url) {
    return caster.load({ url: url, title: live ? 'Rádio_FM' : archiveTitle, artist: 'STVR', image: CAST_IMAGE, live: live, time: live ? 0 : archiveTime });
  }
  castLoading = live ? 'live' : archiveOrigUrl;
  castSlow = false; castError = '';
  castHalted();
  var loaded = live ? load(STREAM_HQ).catch(function(e) {
    if (e.name === 'AbortError' || !castOn()) throw e;
    castSlow = true;
    send('STATE');
    return load(STREAM_LQ);
  }) : load(archiveOrigUrl);
  loaded.then(function() {
    dropLocal();
    castLoading = ''; castSlow = false;
    castSync();
    startPolling();
  }, function(e) {
    if (e.name === 'AbortError') return;   // nahradil ho iný zdroj alebo ho používateľ zastavil
    castLoading = ''; castSlow = false;
    if (!castOn()) return;   // koniec spojenia rieši castChanged()
    castError = 'Zariadenie toto vysielanie neprehralo.';
    // hrá tu: relácia by nechala hlasitosť a mute na tichom zariadení a oneskorený LOAD by hral popri tom
    if (audio) { caster.stop().catch(function() {}); send('STATE'); }
    else { caster.stopMedia().catch(function() {}); castSync(); }
  });
}

function castHalted() {
  clearTimeout(castHalting);
  castHalting = 0;
}

function castHalt(pause) {
  castHalted();
  // Zariadenie ešte chvíľu hlási, že hrá. Ak do 20 s nestíchne, ukáže sa znova jeho skutočný stav.
  castHalting = setTimeout(function() { castHalted(); if (castOut()) castSync(); }, 20000);
  if (!pause || castLoading) {
    castLoading = ''; castSlow = false;
    caster.stopMedia().catch(function() {});
  } else caster.pause().catch(function() {});
}

// Posuvník pošle desiatky hodnôt za sekundu, na zariadenie ide vždy len posledná
function castSetVolume(level) {
  castVolume = level;
  if (castVolumeBusy) return;
  castVolumeBusy = true;
  (function next() {
    var v = castVolume;
    castVolume = null;
    caster.setVolume(v).catch(function() {}).then(function() {
      if (castVolume !== null) next();
      else castVolumeBusy = false;
    });
  })();
}

// Nový dokument počas castovania: background.js poslal uloženú reláciu v URL
if (params.get('castSession')) castJoin(params.get('castSession'));

// ── Message handler ───────────────────────────────────────────────────────────

// Pasívny polling — beží aj pri archíve, nečinný dokument zavrie
// startPolling() ho pri živom streame nahradí rýchlejším 30s intervalom
setTimeout(function() {
  fetchPlaylist();
  fetchGenre();
  scheduleGenre();
}, 1000);
pollTimer = setInterval(pollPlaylist, 60000);

chrome.runtime.onMessage.addListener(function(msg, _, sendResponse) {
  if (msg.target !== 'offscreen') return false;
  // Kým sa obnovuje spojenie so zariadením, nevie sa, či má hrať ono alebo tento dokument
  if (castState.status === 'connecting' && !audio && /^(PLAY|STOP|TOGGLE|PLAY_ARCHIVE|TOGGLE_ARCHIVE|SEEK)$/.test(msg.action)) castReady.then(function() { command(msg); });
  else command(msg);
  sendResponse(state());
  return true;
});

function command(msg) {
  if (msg.action === 'PLAY')        play();
  else if (msg.action === 'STOP')   stop();
  else if (msg.action === 'TOGGLE') ((isPlaying || isBuffering) && quality !== 'ARCHÍV') ? stop() : play();
  else if (msg.action === 'TOGGLE_ARCHIVE') (quality === 'ARCHÍV' && (isPlaying || isBuffering)) ? pauseArchive() : resumeArchive();
  else if (msg.action === 'CAST_JOIN')  castJoin(msg.session, 3).then(function(ok) { if (!ok) { castError = 'Zariadenie sa nepodarilo pripojiť.'; send('STATE'); } });
  else if (msg.action === 'CAST_STOP')  { castError = ''; if (castOn()) caster.stop().catch(function() {}); }
  else if (castOn() && msg.action === 'SET_VOLUME') castSetVolume(Math.max(0, Math.min(1, msg.volume)));
  else if (castOn() && msg.action === 'SET_MUTE')   caster.setMuted(!!msg.muted).catch(function() {});
  else if (msg.action === 'SET_VOLUME') { volume = Math.max(0, Math.min(1, msg.volume)); if (audio) audio.volume = volume; }
  else if (msg.action === 'SET_MUTE')   { muted = !!msg.muted; if (audio) audio.muted = muted; }
  else if (msg.action === 'PLAY_ARCHIVE') { playArchive(msg.url, msg.title, msg.time, msg.duration); }
  else if (msg.action === 'SEEK') {
    if (typeof msg.time === 'number' && isFinite(msg.time) && archiveOrigUrl) {
      archiveTime = Math.max(0, msg.time);
      if (castOut() && castState.url === archiveOrigUrl) caster.seek(archiveTime).catch(function() {});
      else if (quality === 'ARCHÍV' && audio) audio.currentTime = archiveTime;
      if (castOn() && castLoading === archiveOrigUrl) castLoad(false);
      sendProgress({ save: true });
    }
  }
}