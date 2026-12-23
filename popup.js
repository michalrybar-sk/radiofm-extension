const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const playBtn    = $('playBtn'),   iconPlay = $('iconPlay'), iconStop = $('iconStop');
const footerQual = $('footerQual');
const genreTime  = $('genreTime');
const trackEl    = $('trackName'), loadingEl = $('loadingEl'), vizLive = $('vizLive');
const liveRow    = $('liveRow'),   archiveRow = $('archiveRow'), archiveBtn = $('archiveBtn');
const iconArchPlay = $('iconArchPlay'), iconArchPause = $('iconArchPause');
const archiveLabel = $('archiveLabel'), archiveName = $('archiveName'), vizArch = $('vizArch');
const liveBadge  = $('liveBadge'), liveDot = $('liveDot'),   liveText = $('liveText');
const volSlider  = $('volSlider'), volVal = $('volVal'),     volIcon = $('volIcon');
const genreBar   = $('genreBar'),  genreText = $('genreText');
const plToggle   = $('plToggle'),  plArrow = $('plArrow'),   plBody = $('plBody'), plCount = $('plCount');
const wcToggle = $('wcToggle'), wcArrow = $('wcArrow'), wcBody = $('wcBody');
const wcImg1 = $('wcImg1'), wcImg2 = $('wcImg2');
const WC_URL1 = 'https://webcam.rtvs.sk/fmcamera000M.jpg';
const WC_URL2 = 'https://webcam.rtvs.sk/fmcamera2000M.jpg';

let plOpen = false, isCurrentlyPlaying = false, isArchivePlaying = false;
let wcOpen = false, wcInterval = null;
let seekDragging = false;
let currentArchiveEpUrl = null;
let countdownTimer = null, countdownSec = 0;
let isMuted = false;
let playedEps = new Set();

// Load persisted state from storage
chrome.storage.local.get(['playedEps', 'plOpen', 'wcOpen'], r => {
  if (r && r.playedEps) playedEps = new Set(r.playedEps);
  // plOpen not in storage = first install → default open
  // plOpen === false = user explicitly closed it → keep closed
  // plOpen === true  = user opened it → keep open
  const shouldOpen = (r.plOpen === undefined) ? true : r.plOpen;
  if (shouldOpen) {
    plOpen = true;
    plBody.classList.add('open');
    plArrow.classList.add('open');
  }
  if (r.wcOpen) {
    wcOpen = true;
    wcBody.classList.add('open');
    wcArrow.classList.add('open');
    wcRefresh();
    wcInterval = setInterval(wcRefresh, 30000);
  }
});

function wcRefresh() {
  const t = Date.now();
  wcImg1.src = WC_URL1 + '?t=' + t;
  wcImg2.src = WC_URL2 + '?t=' + t;
}

wcToggle.addEventListener('click', () => {
  wcOpen = !wcOpen;
  wcBody.classList.toggle('open', wcOpen);
  wcArrow.classList.toggle('open', wcOpen);
  chrome.storage.local.set({ wcOpen });
  if (wcOpen) {
    wcRefresh();
    wcInterval = setInterval(wcRefresh, 30000);
  } else {
    clearInterval(wcInterval);
    wcInterval = null;
  }
});

// ── Countdown ────────────────────────────────────────────────────────────────

function startCountdown(sec) {
  stopCountdown();
  if (!loadingEl) return;
  countdownSec = sec;
  const txt = loadingEl.querySelector('.loading-txt');
  txt.innerHTML = 'NAČÍTAVAM STREAM… <span class="loading-count">' + countdownSec + 's</span>';
  countdownTimer = setInterval(function() {
    countdownSec--;
    if (countdownSec <= 0) { stopCountdown(); return; }
    txt.innerHTML = 'NAČÍTAVAM STREAM… <span class="loading-count">' + countdownSec + 's</span>';
  }, 1000);
}

function stopCountdown() {
  clearInterval(countdownTimer);
  countdownTimer = null;
  if (!loadingEl) return;
  const txt = loadingEl.querySelector('.loading-txt');
  if (txt) txt.textContent = 'NAČÍTAVAM STREAM…';
}

// ── Volume ────────────────────────────────────────────────────────────────────

function setSlider(v) {
  volSlider.value = v;
  volSlider.style.background = `linear-gradient(to right,#E30613 ${v}%,#222 ${v}%)`;
  volVal.textContent = v + '%';
  volIcon.classList.toggle('active', v > 0);
}
setSlider(100);
let volTouched = 0;

function setMuted(m) {
  isMuted = m;
  volIcon.classList.toggle('muted', isMuted);
  volIcon.closest('.vol-section').classList.toggle('muted', isMuted);
  volIcon.querySelector('.icon-sound').style.display = isMuted ? 'none' : '';
  volIcon.querySelector('.icon-mute').style.display  = isMuted ? '' : 'none';
}

volIcon.addEventListener('click', () => {
  setMuted(!isMuted);
  chrome.runtime.sendMessage({ action: 'SET_MUTE', muted: isMuted });
});

volSlider.addEventListener('input', () => {
  const v = +volSlider.value;
  volTouched = Date.now();
  setSlider(v);
  chrome.runtime.sendMessage({ action: 'SET_VOLUME', volume: v / 100 });
});

// ── Cast ──────────────────────────────────────────────────────────────────────

const castBtn = $('castBtn'), castBar = $('castBar'), castText = $('castText'), castStop = $('castStop'), castLoad = $('castLoad');
let isCasting = false;
castBtn.hidden = typeof PresentationRequest === 'undefined';

castBtn.addEventListener('click', () => {
  if (!isCasting) chrome.runtime.sendMessage({ action: 'OPEN_CAST' });
});
castStop.addEventListener('click', () => chrome.runtime.sendMessage({ action: 'CAST_STOP' }));

function applyCast(c, active) {
  isCasting = c.status === 'connected';
  const connecting = c.status === 'connecting';
  let text = c.error || '';
  if (connecting) text = 'Pripájam zariadenie…';
  else if (isCasting && c.loading) text = `Pripravuje sa na: ${c.device}${c.slow ? ' (môže to trvať pol minúty)' : ''}`;
  else if (isCasting && c.halting) text = `Zastavuje sa: ${c.device}`;
  else if (isCasting && !text) text = `${active ? 'Hrá na' : 'Pripojené'}: ${c.device}${c.volume === 0 ? ' – hlasitosť je na nule' : ''}`;
  if (castText.textContent !== text) castText.textContent = text;   // názov zariadenia len ako text, nie HTML
  castBar.hidden  = !text;
  castLoad.hidden = !(connecting || (isCasting && (c.loading || c.halting)));
  castStop.hidden = !isCasting;
  castBtn.classList.toggle('on', isCasting);
  castBtn.disabled = connecting;
}

// ── Archive ──────────────────────────────────────────────────────────────────

const tabPlaylist   = $('tabPlaylist');
const tabArchive    = $('tabArchive');
const playlistPanel = $('playlistPanel');
const archivePanel  = $('archivePanel');
const archiveSelect     = $('archiveSelect');
const archiveBody       = $('archiveBody');
const archiveDescShared = $('archiveDescShared');
const archiveDescText   = $('archiveDescText');
const footerLink        = $('footerLink');

// Constant scroll speed: 40px/s — duration = textLength * charWidth / 40
function scrollDur(text) {
  return Math.max(4, Math.round(text.length * 7 / 40)) + 's';
}

function buildEpRow(title, url, desc, date) {
  const playing    = !!currentArchiveEpUrl && url === currentArchiveEpUrl;
  const wasPlayed  = !playing && playedEps.has(url);
  const showDesc   = desc && desc.length > 0;
  const scrollDesc = showDesc && desc.length > 36;
  const dur        = scrollDesc ? scrollDur(desc) : '';
  const descHtml   = showDesc
    ? `<div class="ep-desc-outer"><div class="ep-desc${scrollDesc ? ' scroll' : ''}" ${scrollDesc ? `style="--scroll-dur:${dur}"` : ''}>${scrollDesc ? `<span>${esc(desc)}&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;${esc(desc)}</span>` : esc(desc)}</div></div>`
    : '';
  return `<div class="ep-row${playing ? ' playing' : ''}" data-url="${esc(url)}" data-title="${esc(title)}">
    <div class="ep-top">
      <svg class="ep-icon" width="14" height="14" viewBox="0 0 24 24" fill="${playing ? '#E30613' : '#555'}"><path d="M8 5v14l11-7z"/></svg>
      <div class="ep-info"><div class="ep-title">${esc(title)}</div></div>
      <span class="ep-date${wasPlayed ? ' played' : ''}">${esc(date)}</span>
    </div>${descHtml}
  </div>`;
}

function processArchiveXml(xml, seriesId) {
  const doc = new DOMParser().parseFromString(xml, 'text/xml');
  let items = [...doc.querySelectorAll('item')];
  if (!seriesId) {
    items = items.filter(item => {
      const title = item.querySelector('title')?.textContent || '';
      return title.includes('_FM') || title.includes('Demovnica') ||
             title.includes('Osmička') || title.includes('Encyklopédia') ||
             title.includes('Storočnica') || title.includes('Pozor, spoiler') ||
             title.includes('Nová hudba') || title.includes('Živé mesto') ||
             title.includes('Bicie!') || title.includes('Nedeľná chvíľka');
    }).slice(0, 16);
  } else {
    items = items.slice(0, 8);
  }
  if (!items.length) {
    archiveDescShared.style.display = 'none';
    archivePanel.classList.remove('has-desc');
    archiveBody.innerHTML = '<div class="ep-empty">Žiadne epizódy</div>';
    return;
  }

  // Detect whether all episodes share the same description (typical for series overviews)
  const allDescs = items.map(item => (item.querySelector('description')?.textContent || '').trim());
  const allSameDesc = allDescs.length > 0
    && allDescs.every(d => d.length > 0)             // every item has a desc
    && allDescs.every(d => d === allDescs[0]);        // all are identical

  if (allSameDesc) {
    // Show one shared description under the select, hide per-episode descs
    const desc = allDescs[0];
    const scrollDesc = desc.length > 36;
    const dur = scrollDesc ? scrollDur(desc) : '';
    archiveDescText.className = 'ep-desc' + (scrollDesc ? ' scroll' : '');
    if (scrollDesc) {
      archiveDescText.style.setProperty('--scroll-dur', dur);
      archiveDescText.innerHTML = `<span>${esc(desc)}&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;${esc(desc)}</span>`;
    } else {
      archiveDescText.style.removeProperty('--scroll-dur');
      archiveDescText.textContent = desc;
    }
    archiveDescShared.style.display = '';
    archivePanel.classList.add('has-desc');      // shrink archive-body to compensate (+29px)
  } else {
    archiveDescShared.style.display = 'none';
    archivePanel.classList.remove('has-desc');
  }

  archiveBody.innerHTML = items.map((item, idx) => {
    const title = item.querySelector('title')?.textContent || '';
    const epUrl = item.querySelector('enclosure')?.getAttribute('url') || '';
    const pub   = item.querySelector('pubDate')?.textContent || '';
    // Pass empty desc when shared desc is shown — avoids duplicate text on every row
    const desc  = allSameDesc ? '' : allDescs[idx];
    const date  = pub ? new Date(pub).toLocaleDateString('sk-SK', {day:'numeric',month:'numeric',year:'numeric'}) : '';
    return buildEpRow(title, epUrl, desc, date);
  }).join('');
  const playingRow = archiveBody.querySelector('.ep-row.playing');
  if (playingRow) setTimeout(() => playingRow.scrollIntoView({ block: 'nearest', behavior: 'smooth' }), 100);
}

function loadArchiveFeed(seriesId) {
  archiveDescShared.style.display = 'none';
  archivePanel.classList.remove('has-desc');
  archiveBody.innerHTML = '<div class="ep-empty">Načítavam…</div>';
  chrome.runtime.sendMessage({ action: 'FETCH_ARCHIVE', seriesId: seriesId || '' }, resp => {
    void chrome.runtime.lastError;
    if ((seriesId || '') !== archiveSelect.value) return;   // medzitým bola vybraná iná relácia
    if (!resp || !resp.ok) {
      archiveBody.innerHTML = '<div class="ep-empty ep-retry">Chyba načítania — <span class="ep-retry-btn">skúsiť znovu</span></div>';
      archiveBody.querySelector('.ep-retry-btn')?.addEventListener('click', () => loadArchiveFeed(seriesId));
      return;
    }
    processArchiveXml(resp.data, seriesId);
  });
}

tabPlaylist.addEventListener('click', () => {
  tabPlaylist.classList.add('active'); tabArchive.classList.remove('active');
  playlistPanel.classList.remove('hidden'); archivePanel.classList.remove('active');
  footerLink.href = 'https://fm.stvr.sk/playlist'; footerLink.textContent = 'Playlist_FM';
});

tabArchive.addEventListener('click', () => {
  tabArchive.classList.add('active'); tabPlaylist.classList.remove('active');
  playlistPanel.classList.add('hidden'); archivePanel.classList.add('active');
  footerLink.href = 'https://www.stvr.sk/radio/archiv?ord=ch&radiostation=2'; footerLink.textContent = 'Archív_FM';
  if (!archiveBody.querySelector('.ep-row')) loadArchiveFeed(archiveSelect.value);
});

archiveSelect.addEventListener('change', () => { loadArchiveFeed(archiveSelect.value); });

// Highlight of the episode list follows currentArchiveEpUrl only
const markEps = () => archiveBody.querySelectorAll('.ep-row').forEach(r => {
  const cur = !!currentArchiveEpUrl && r.dataset.url === currentArchiveEpUrl;
  r.classList.toggle('playing', cur);
  r.querySelector('svg').setAttribute('fill', cur ? '#E30613' : '#555');
  const d = r.querySelector('.ep-date');
  if (d) d.classList.toggle('played', !cur && playedEps.has(r.dataset.url));
});

archiveBody.addEventListener('click', e => {
  const row = e.target.closest('.ep-row');
  if (!row) return;
  const url = row.dataset.url; const title = row.dataset.title;
  if (!url) return;
  currentArchiveEpUrl = url;
  playedEps.add(url);
  markEps();
  chrome.storage.local.set({ playedEps: [...playedEps] });
  chrome.runtime.sendMessage({ action: 'PLAY_ARCHIVE', url, title });
});

// ── Seek bar ──────────────────────────────────────────────────────────────────

const archiveSeek    = $('archiveSeek');
const archiveSeekBar = $('archiveSeekBar');
const archiveTimeCur = $('archiveTimeCur');
const archiveTimeDur = $('archiveTimeDur');

function fmtTime(sec) {
  if (!isFinite(sec) || sec < 0) return '0:00';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return m + ':' + String(s).padStart(2, '0');
}

function showSeek(cur, dur) {
  if (seekDragging) return;
  cur = cur || 0; dur = dur || 0;
  if (!(dur > 0)) { archiveSeek.classList.remove('visible'); return; }
  archiveSeekBar.max   = Math.floor(dur);
  archiveSeekBar.value = Math.floor(cur);
  const pct = (cur / dur * 100).toFixed(1);
  archiveSeekBar.style.background = `linear-gradient(to right,#E30613 ${pct}%,#222 ${pct}%)`;
  archiveSeekBar.setAttribute('aria-valuetext', fmtTime(cur) + ' z ' + fmtTime(dur));
  archiveTimeCur.textContent = fmtTime(cur);
  archiveTimeDur.textContent = fmtTime(dur);
  archiveSeek.classList.add('visible');
}

archiveSeekBar.addEventListener('pointerdown', () => { seekDragging = true; });
// Deferred, so that `change` (fires after pointerup) still sees the dragged value
const endDrag = () => setTimeout(() => { seekDragging = false; }, 0);
window.addEventListener('pointerup', endDrag);
window.addEventListener('pointercancel', endDrag);
archiveSeekBar.addEventListener('input', () => {
  archiveTimeCur.textContent = fmtTime(+archiveSeekBar.value);
  archiveSeekBar.setAttribute('aria-valuetext', fmtTime(+archiveSeekBar.value) + ' z ' + fmtTime(+archiveSeekBar.max));
});
archiveSeekBar.addEventListener('change', () => {
  seekDragging = false;
  chrome.runtime.sendMessage({ action: 'SEEK', time: +archiveSeekBar.value });
});

// ── Playlist body click (current row → switch back to live) ───────────────────

plBody.addEventListener('click', e => {
  const current = e.target.closest('.pl-row.current');
  if (!current) return;
  if (e.target.closest('.pl-left') || e.target.closest('.pl-text')) {
    if (current.classList.contains('archive-active')) chrome.runtime.sendMessage({ action: 'PLAY' });
  }
});

plToggle.addEventListener('click', () => {
  plOpen = !plOpen;
  plBody.classList.toggle('open', plOpen);
  plArrow.classList.toggle('open', plOpen);
  chrome.storage.local.set({ plOpen });
});

function renderPlaylist(items) {
  if (!items || !items.length) {
    plCount.textContent = '—';
    plBody.innerHTML = '<div class="pl-empty">Zapni rádio pre načítanie playlistu…</div>';
    return;
  }
  plCount.textContent = items.length;
  plBody.innerHTML = items.map((item, i) => `
    <div class="pl-row${i === 0 ? ' current' : ''}${i === 0 && isArchivePlaying ? ' archive-active' : ''}">
      <div class="pl-left">
        <span class="pl-time">${esc(item.time)}</span>
        <div class="pl-mini-viz${i === 0 && isCurrentlyPlaying ? ' active' : ''}">
          <span></span><span></span><span></span>
        </div>
      </div>
      <div class="pl-info">
        <div class="pl-text">
          <div class="pl-artist">${esc(item.artist)}</div>
          <div class="pl-song">${esc(item.song)}</div>
        </div>
        <a class="pl-spotify" href="spotify:search:${encodeURIComponent(item.artist + ' ' + item.song)}" target="_blank" title="Hľadať na Spotify">
          <svg viewBox="0 0 24 24"><path d="M12 0C5.4 0 0 5.4 0 12s5.4 12 12 12 12-5.4 12-12S18.66 0 12 0zm5.521 17.34c-.24.359-.66.48-1.021.24-2.82-1.74-6.36-2.101-10.561-1.141-.418.122-.779-.179-.899-.539-.12-.421.18-.78.54-.9 4.56-1.021 8.52-.6 11.64 1.32.42.18.479.659.301 1.02zm1.44-3.3c-.301.42-.841.6-1.262.3-3.239-1.98-8.159-2.58-11.939-1.38-.479.12-1.02-.12-1.14-.6-.12-.48.12-1.021.6-1.141C9.6 9.9 15 10.561 18.72 12.84c.361.181.54.78.241 1.2zm.12-3.36C15.24 8.4 8.82 8.16 5.16 9.301c-.6.179-1.2-.181-1.38-.721-.18-.601.18-1.2.72-1.381 4.26-1.26 11.28-1.02 15.721 1.621.539.3.719 1.02.419 1.56-.299.421-1.02.599-1.559.3z"/></svg>
        </a>
      </div>
    </div>`).join('');
}

// ── Now playing ───────────────────────────────────────────────────────────────

// Name of a row; marquee only in an `on` row and only when the text really overflows, else ellipsis
function showName(row, el, text) {
  const key = row.classList.contains('on') + '|' + el.clientWidth + '|' + text;
  if (el.dataset.key === key) return;
  el.dataset.key = key;
  el.className = 'track-name';
  el.title = text;
  el.innerHTML = `<span>${esc(text)}</span>`;
  if (row.classList.contains('on') && el.scrollWidth > el.clientWidth) {
    el.classList.add('scroll');
    el.innerHTML = `<span>${esc(text)}&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;${esc(text)}</span>`;
  }
}

// ── State ─────────────────────────────────────────────────────────────────────

function applyState(s) {
  if (s.cast) applyCast(s.cast, s.isPlaying || s.isBuffering);
  const active = s.isPlaying || s.isBuffering;
  const liveOn = active && s.quality !== 'ARCHÍV';
  const archOn = active && s.quality === 'ARCHÍV';
  isCurrentlyPlaying = liveOn && s.isPlaying;
  isArchivePlaying   = archOn;

  liveRow.classList.toggle('on', liveOn);
  playBtn.classList.toggle('playing', liveOn);
  iconPlay.style.display = liveOn ? 'none'  : 'block';
  iconStop.style.display = liveOn ? 'block' : 'none';
  playBtn.setAttribute('aria-label', liveOn ? 'Zastaviť live' : 'Spustiť live');
  playBtn.title = liveOn ? 'Zastaviť live' : 'Spustiť live';
  vizLive.classList.toggle('on', liveOn && s.isPlaying && !s.isBuffering);
  liveBadge.classList.toggle('off', !active);
  liveDot.classList.toggle('pulse', active);
  liveText.textContent = liveOn ? 'LIVE' : archOn ? 'ARCHÍV' : 'OFFLINE';

  stopCountdown();
  const loading = liveOn && s.isBuffering;
  loadingEl.classList.toggle('show', loading);
  trackEl.parentElement.hidden = loading;
  if (loading) { if (!isCasting) startCountdown(8); }   // zariadenie potrebuje dlhšie, odpočet by klamal
  else {
    const p = s.playlist && s.playlist[0];
    showName(liveRow, trackEl, liveOn ? (s.track || 'Načítavam…') : p ? p.artist + ' – ' + p.song : 'Stlač play');
    trackEl.classList.toggle('idle', liveOn ? !s.track : !p);
  }

  archiveRow.hidden = !s.archiveUrl;
  archiveRow.classList.toggle('on', archOn);
  archiveBtn.classList.toggle('playing', archOn);
  iconArchPlay.style.display  = archOn ? 'none'  : 'block';
  iconArchPause.style.display = archOn ? 'block' : 'none';
  archiveBtn.setAttribute('aria-label', archOn ? 'Pozastaviť epizódu' : 'Pokračovať v epizóde');
  archiveBtn.title = archOn ? 'Pozastaviť epizódu' : 'Pokračovať v epizóde';
  vizArch.classList.toggle('on', archOn && s.isPlaying && !s.isBuffering);
  archiveLabel.textContent = archOn ? (s.isBuffering ? 'ARCHÍV · NAČÍTAVAM' : 'ARCHÍV') : 'ARCHÍV · PAUZA';
  showName(archiveRow, archiveName, s.archiveTitle || '');

  if ((s.archiveUrl || null) !== currentArchiveEpUrl) { seekDragging = false; currentArchiveEpUrl = s.archiveUrl || null; markEps(); }

  if (s.genre) {
    const g = s.genre;
    const scroll = g.length > 28;
    genreText.className = 'genre-text' + (scroll ? ' scroll' : '');
    genreText.innerHTML = scroll ? `<span>${esc(g)}&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;${esc(g)}</span>` : esc(g);
    genreTime.textContent = s.genreTime || '';
    genreBar.style.display = 'flex';
  }

  const currentRow = plBody.querySelector('.pl-row.current');
  if (currentRow) currentRow.classList.toggle('archive-active', archOn);

  showSeek(s.archiveTime, s.archiveUrl ? s.archiveDuration : 0);

  footerQual.textContent = liveOn ? (s.quality || '—') : archOn ? 'ARCHÍV' : '—';
  footerQual.style.color = archOn ? 'var(--red-text)' : '#979797';
  // Pri castovaní ovláda posuvník zariadenie. To potvrdzuje hlasitosť oneskorene, preto počas ťahania neprepisuj.
  const out = isCasting ? s.cast : s;
  if (typeof out.volume === 'number' && !(isCasting && Date.now() - volTouched < 1000)) setSlider(Math.round(out.volume * 100));
  if (typeof out.muted === 'boolean')   setMuted(out.muted);
  if (s.playlist && s.playlist.length) renderPlaylist(s.playlist);
}

// ── Play button ───────────────────────────────────────────────────────────────

playBtn.addEventListener('click', () => chrome.runtime.sendMessage({ action: 'TOGGLE' }));
archiveBtn.addEventListener('click', () => chrome.runtime.sendMessage({ action: 'TOGGLE_ARCHIVE' }));

// ── Messages ──────────────────────────────────────────────────────────────────

chrome.runtime.onMessage.addListener(msg => {
  if (msg.type === 'STATE' || msg.type === 'PLAYLIST' || msg.type === 'GENRE') applyState(msg);
  if (msg.type === 'ARCHIVE_PROGRESS' && !msg.ended && msg.archiveUrl === currentArchiveEpUrl) showSeek(msg.archiveTime, msg.archiveDuration);
});

// ── Init ──────────────────────────────────────────────────────────────────────

// Load genre immediately on popup open
fetch('https://fm.stvr.sk/json/snippet/broadcast_right.json?channel=2&target=snippet-broadcast-2-right', { cache: 'no-store' })
  .then(r => r.ok ? r.json() : Promise.reject())
  .then(d => {
    const html = (d.snippets || {})['snippet-broadcast-2-right'] || '';
    const mt = html.match(/<strong[^>]*>([^<]+)<\/strong>/);
    const mg = html.match(/<span>([^<]+)<\/span>\s*<\/span>/);
    if (mg) {
      const g = new DOMParser().parseFromString(mg[1], 'text/html').body.textContent.trim();
      const t = mt ? mt[1].trim() : '';
      const scroll = g.length > 28;
      genreText.className = 'genre-text' + (scroll ? ' scroll' : '');
      genreText.innerHTML = scroll ? `<span>${esc(g)}&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;${esc(g)}</span>` : esc(g);
      genreTime.textContent = t;
      genreBar.style.display = 'flex';
    }
  }).catch(() => {});

chrome.runtime.sendMessage({ action: 'GET_STATE' }, s => {
  if (!chrome.runtime.lastError && s) {
    applyState(s);
    // Restore archive tab if archive is playing or loading
    if (s.quality === 'ARCHÍV' && (s.isPlaying || s.isBuffering)) {
      // Switch to archive tab
      tabArchive.classList.add('active');    tabPlaylist.classList.remove('active');
      playlistPanel.classList.add('hidden'); archivePanel.classList.add('active');
      footerLink.href        = 'https://www.stvr.sk/radio/archiv?ord=ch&radiostation=2';
      footerLink.textContent = 'Archív_FM';
      // Auto-select the matching series in archive-select
      let selectedSeriesId = '';
      if (s.archiveTitle) {
        const seriesName = s.archiveTitle.split(' (')[0].trim();
        for (const opt of archiveSelect.options) {
          if (opt.value !== '' && opt.text.trim() === seriesName) {
            archiveSelect.value = opt.value;
            selectedSeriesId    = opt.value;
            break;
          }
        }
      }
      loadArchiveFeed(selectedSeriesId);
    }
  }
});
