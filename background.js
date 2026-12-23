var cachedState = { isPlaying: false, isBuffering: false, volume: 1.0, muted: false, genre: '', genreTime: '', track: '', playlist: [], quality: '', archiveUrl: '', archiveTitle: '', archiveTime: 0, archiveDuration: 0, cast: { status: 'idle' } };

var archiveCache = {};
var ARCHIVE_CACHE_TTL = 10 * 60 * 1000;

var archiveQueue = Promise.resolve();   // zápisy pozícií po jednom (čítaj-uprav-zapíš)
var archiveSavedAt = 0;

function saveArchive(msg) {
  var now = Date.now();
  if (!msg.save && !msg.ended && now - archiveSavedAt < 5000) return;
  archiveSavedAt = now;
  archiveQueue = archiveQueue.then(async function() {
    var pos = (await chrome.storage.local.get('archivePositions')).archivePositions || {};
    if (msg.ended) delete pos[msg.archiveUrl];
    else pos[msg.archiveUrl] = { time: msg.archiveTime || 0, duration: msg.archiveDuration || 0, ts: now };
    var keys = Object.keys(pos);
    if (keys.length > 100) keys.sort(function(a, b) { return pos[b].ts - pos[a].ts; }).slice(100).forEach(function(k) { delete pos[k]; });
    var data = { archivePositions: pos };
    if (!msg.ended) data.archiveCurrent = { url: msg.archiveUrl, title: msg.archiveTitle || '' };
    await chrome.storage.local.set(data);
    if (msg.ended) await chrome.storage.local.remove('archiveCurrent');
  }).catch(function() {});   // chyba zápisu nesmie zlomiť reťaz
}

var offscreenPending = null;

// Chrome can close the document at any time, so check on every call. Concurrent calls share one check.
function ensureOffscreen() {
  if (!offscreenPending) {
    offscreenPending = openOffscreen()
      .catch(function(e) { console.warn('[OFFSCREEN]', e && e.message); })
      .finally(function() { offscreenPending = null; });
  }
  return offscreenPending;
}

async function openOffscreen() {
  try {
    var ctxs = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
    if (ctxs.length > 0) return;
  } catch(e) {}   // Chrome < 116 has no getContexts; createDocument then rejects if the document exists
  await archiveQueue;   // uložená pozícia musí byť zapísaná skôr, než ju prečítame
  var local = await chrome.storage.local.get(['volume', 'archiveCurrent', 'archivePositions', 'castSession']);
  var session = await chrome.storage.session.get('muted');
  if (typeof local.volume === 'number') cachedState.volume = local.volume;
  cachedState.muted = !!session.muted;
  var wasActive = cachedState.isPlaying || cachedState.isBuffering;
  var ep = local.archiveCurrent && local.archiveCurrent.url ? local.archiveCurrent : null;
  var pos = (ep && (local.archivePositions || {})[ep.url]) || {};
  // In the URL, so the document never reports default volume and mute (and starts with the saved episode)
  var q = new URLSearchParams({ volume: cachedState.volume, muted: cachedState.muted ? 1 : 0 });
  if (ep) {
    q.set('archiveUrl', ep.url);
    q.set('archiveTitle', ep.title || '');
    q.set('archiveTime', pos.time || 0);
    q.set('archiveDuration', pos.duration || 0);
  }
  if (local.castSession) q.set('castSession', local.castSession);   // the device may still be playing

  await chrome.offscreen.createDocument({
    url: 'offscreen.html?' + q,
    // AUDIO_PLAYBACK alone lets Chrome close the document after 30 s of silence (mute, volume 0)
    reasons: ['AUDIO_PLAYBACK', 'DOM_PARSER'],
    justification: 'Plays the Radio_FM live stream and archive episodes, and uses DOMParser to read the now-playing track list from the station\'s HTML while the radio is on, including when it is muted.'
  });

  // New document = nothing is playing, whatever the cache says; a saved episode is only remembered (quality stays empty)
  Object.assign(cachedState, {
    isPlaying: false, isBuffering: false, quality: '', track: '',
    archiveUrl: ep ? ep.url : '', archiveTitle: ep ? ep.title || '' : '', archiveTime: pos.time || 0, archiveDuration: pos.duration || 0,
    cast: { status: local.castSession ? 'connecting' : 'idle' }
  });
  if (wasActive) chrome.runtime.sendMessage(Object.assign({}, cachedState, { type: 'STATE' }), function() { void chrome.runtime.lastError; });
}

function relay(msg, sendResponse) {
  ensureOffscreen().then(function() {
    chrome.runtime.sendMessage(Object.assign({}, msg, { target: 'offscreen' }), function(resp) {
      void chrome.runtime.lastError;
      if (resp) Object.assign(cachedState, resp);
      // While casting these control the device and resp keeps the local values. A document that is still loading does not reply.
      var kept = resp || (cachedState.cast.status === 'connected' ? cachedState : msg);
      if (msg.action === 'SET_VOLUME') chrome.storage.local.set({ volume: kept.volume });
      if (msg.action === 'SET_MUTE')   chrome.storage.session.set({ muted: !!kept.muted });
      if (sendResponse) sendResponse(cachedState);
    });
  });
}

chrome.runtime.onMessage.addListener(function(msg, _, sendResponse) {
  // From offscreen -- update cache and forward to popup
  if (msg.from === 'offscreen') {
    if (msg.type === 'CAST_SESSION') {
      if (msg.session) chrome.storage.local.set({ castSession: msg.session });
      else chrome.storage.local.remove('castSession');
      return false;
    }
    Object.assign(cachedState, {
      isPlaying:    msg.isPlaying    !== undefined ? msg.isPlaying    : cachedState.isPlaying,
      isBuffering:  msg.isBuffering  !== undefined ? msg.isBuffering  : cachedState.isBuffering,
      volume:       msg.volume       !== undefined ? msg.volume       : cachedState.volume,
      muted:        msg.muted        !== undefined ? msg.muted        : cachedState.muted,
      genre:        msg.genre        !== undefined ? msg.genre        : cachedState.genre,
      genreTime:    msg.genreTime    !== undefined ? msg.genreTime    : cachedState.genreTime,
      quality:      msg.quality      !== undefined ? msg.quality      : cachedState.quality,
      track:        msg.track        !== undefined ? msg.track        : cachedState.track,
      playlist:     msg.playlist     !== undefined ? msg.playlist     : cachedState.playlist,
      archiveUrl:   msg.archiveUrl   !== undefined ? msg.archiveUrl   : cachedState.archiveUrl,
      archiveTitle: msg.archiveTitle !== undefined ? msg.archiveTitle : cachedState.archiveTitle,
      archiveTime:  msg.archiveTime  !== undefined ? msg.archiveTime  : cachedState.archiveTime,
      archiveDuration: msg.archiveDuration !== undefined ? msg.archiveDuration : cachedState.archiveDuration,
      cast:         msg.cast         !== undefined ? msg.cast         : cachedState.cast
    });
    if (msg.type === 'ARCHIVE_PROGRESS' && msg.archiveUrl) saveArchive(msg);
    chrome.runtime.sendMessage(msg, function() { void chrome.runtime.lastError; });
    return false;
  }

  if (!msg.action) return false;

  if (msg.action === 'SET_VOLUME') {
    relay(msg, null);
    sendResponse({ ok: true });
    return false;
  }

  if (msg.action === 'OPEN_CAST') {
    chrome.windows.create({ url: 'cast.html', type: 'popup', width: 400, height: 290 });
    sendResponse({ ok: true });
    return false;
  }

  if (msg.action === 'FETCH_ARCHIVE') {
    var seriesId = msg.seriesId || '';
    var now = Date.now();
    if (archiveCache[seriesId] && (now - archiveCache[seriesId].ts) < ARCHIVE_CACHE_TTL) {
      sendResponse({ ok: true, data: archiveCache[seriesId].data, cached: true });
      return false;
    }
    var url = seriesId
      ? 'https://api.stvr.sk/xml/radio_archive.xml?series=' + seriesId
      : 'https://api.stvr.sk/xml/radio_archive.xml';
    var MAX_ATTEMPTS = 3;
    var RETRY_DELAY = 1500;
    var attempt = function(n) {
      fetch(url, { cache: 'no-store' })
        .then(function(r) { return r.ok ? r.text() : Promise.reject(new Error('http_' + r.status)); })
        .then(function(data) {
          archiveCache[seriesId] = { data: data, ts: Date.now() };
          sendResponse({ ok: true, data: data });
        })
        .catch(function() {
          if (n < MAX_ATTEMPTS) {
            setTimeout(function() { attempt(n + 1); }, RETRY_DELAY);
          } else {
            sendResponse({ ok: false });
          }
        });
    };
    attempt(1);
    return true;
  }

  if (msg.action === 'PLAY_ARCHIVE') {
    archiveQueue
      .then(function() { return chrome.storage.local.get('archivePositions'); })
      .catch(function() { return {}; })
      .then(function(d) {
        var p = (d.archivePositions || {})[msg.url];
        relay(Object.assign({}, msg, { time: p ? p.time : 0, duration: p ? p.duration : 0 }), sendResponse);
      });
    return true;
  }

  relay(msg, sendResponse);
  return true;
});

// Boot: create offscreen (restores saved volume and mute)
ensureOffscreen();
chrome.runtime.onStartup.addListener(ensureOffscreen);
