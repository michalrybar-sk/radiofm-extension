// Minimal Cast sender without the Cast SDK. Used by offscreen.js and cast.js.
// Message format comes from Chromium: chrome/browser/media/router/providers/cast/
// {cast_internal_message_util,cast_session_client_impl,cast_activity_manager}.cc
const CAST_APP_ID = 'CC1AD845'; // Default Media Receiver
const CAST_LOAD_ERRORS = ['LOAD_FAILED', 'LOAD_CANCELLED', 'INVALID_REQUEST', 'INVALID_PLAYER_STATE'];
const CAST_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" };

// onSession gets the id to store for a later rejoin(), or '' once the session is gone.
function createCastSender({ onChange = () => {}, onSession = () => {} } = {}) {
  let connection = null;
  let clientId = '';
  let sessionId = '';
  let mediaSessionId = 0;
  let sequence = 0;
  let pending = new Map();
  let loadError = '';
  let lastLoad = 0;
  let stoppedAt = 0; // equals lastLoad when the newest wish is silence
  let state = idleState();

  // time is the position at the moment timeAt, the device does not report it continuously
  function idleState() {
    return { status: 'idle', device: '', volume: 1, muted: false, player: '', url: '', title: '', time: 0, timeAt: 0, duration: 0 };
  }

  function update(patch) {
    state = { ...state, ...patch };
    onChange(state);
  }

  // Chrome keeps the clientId of a closed page registered in the session, and joining
  // with the same one fails with "No matching route". Every request needs a new one.
  function newRequest() {
    const id = String(Math.floor(Math.random() * 1e15));
    return { id, request: new PresentationRequest(`cast:${CAST_APP_ID}?clientId=${id}&capabilities=audio_out`) };
  }

  function attach(conn, id) {
    connection = conn;
    clientId = id;
    mediaSessionId = 0;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('No new_session within 15 s')), 15000);
      conn.onmessage = (event) => {
        if (conn !== connection) return;
        const message = JSON.parse(event.data);
        handle(message);
        if (message.type === 'new_session') { clearTimeout(timer); resolve(); }
      };
      const ended = (event) => {
        clearTimeout(timer);
        reject(new Error('Connection ended: ' + event.type));
        if (conn !== connection) return;
        connection = null;
        sessionId = '';
        for (const request of pending.values()) request.reject(new Error('Connection ended'));
        pending = new Map();
        // "terminate" means the receiver app ended; after "close" the device may still play.
        if (event.type === 'terminate') onSession('');
        update(idleState());
      };
      conn.onclose = ended;
      conn.onterminate = ended;
    });
  }

  function handle({ type, sequenceNumber, message }) {
    if (type === 'new_session' || type === 'update_session') {
      sessionId = message.sessionId;
      if (type === 'new_session') onSession(sessionId);
      const { friendlyName, volume } = message.receiver;
      update({
        status: 'connected',
        // Chromium HTML-escapes the name. The result is plain text, not safe HTML.
        device: friendlyName.replace(/&(amp|lt|gt|quot|#39);/g, (_, entity) => CAST_ENTITIES[entity]),
        volume: volume?.level ?? state.volume,
        muted: volume?.muted ?? state.muted
      });
      if (message.media?.length) applyMedia(message.media[0]);
    } else if (type === 'v2_message' && message?.type === 'MEDIA_STATUS') {
      applyMedia(message.status[0]);
    }

    const failed = CAST_LOAD_ERRORS.includes(message?.type) && message.type + (message.reason ? ': ' + message.reason : '');
    const request = pending.get(sequenceNumber);
    if (!request) {
      // The LOAD request was already answered with "loading". LOAD_CANCELLED belongs to a replaced one.
      if (failed && message.type !== 'LOAD_CANCELLED') loadError = failed;
      return;
    }
    if (type === 'error') request.reject(new Error(`${message.code}: ${message.description || ''}`));
    else if (failed) request.reject(new Error(failed));
    else request.resolve(message);
  }

  function applyMedia(media) {
    if (!media || media.idleReason === 'INTERRUPTED') return; // replaced by a newer LOAD
    if (media.mediaSessionId) mediaSessionId = media.mediaSessionId;
    const loading = media.playerState === 'IDLE' && media.extendedStatus?.playerState === 'LOADING';
    const patch = { player: loading ? 'LOADING' : media.playerState + (media.idleReason ? ` (${media.idleReason})` : '') };
    if (!loading && media.playerState !== 'IDLE' && typeof media.currentTime === 'number') Object.assign(patch, { time: media.currentTime, timeAt: Date.now() });
    if (media.media?.contentId) patch.url = media.media.contentId;
    if (media.media?.metadata?.title) patch.title = media.media.metadata.title;
    if (media.media?.duration > 0) patch.duration = media.media.duration;
    update(patch);
  }

  // sequenceNumber is mandatory: Chromium CHECKs it for media, volume and stop requests.
  function send(message, timeoutMs = 20000) {
    if (!connection || !sessionId) return Promise.reject(new Error('Not connected'));
    const sequenceNumber = ++sequence;
    let timer;
    return new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`${message.type}: no reply`)), timeoutMs);
      pending.set(sequenceNumber, { resolve, reject });
      connection.send(JSON.stringify({
        type: 'v2_message', clientId, sequenceNumber, timeoutMillis: 0, message: { ...message, sessionId }
      }));
    }).finally(() => {
      clearTimeout(timer);
      pending.delete(sequenceNumber);
    });
  }

  function sendMedia(type, extra) {
    if (!mediaSessionId) return Promise.reject(new Error('Nothing is loaded'));
    return send({ type, mediaSessionId, ...extra });
  }

  return {
    // Must be called straight from a click, and the page must stay open until it resolves.
    async connect() {
      const { id, request } = newRequest();
      update({ status: 'connecting' });
      try {
        await attach(await request.start(), id);
      } catch (e) {
        update({ status: connection ? 'connected' : 'idle' });
        throw e;
      }
    },

    // Needs no click. Works from any extension page while the session runs on the device.
    async rejoin(session, attempts = 3) {
      update({ status: 'connecting' });
      for (let i = 0; i < attempts; i++) {
        if (i) await new Promise((r) => setTimeout(r, 1500));
        const { id, request } = newRequest();
        try {
          await attach(await request.reconnect('cast-session_' + session), id);
          await send({ type: 'MEDIA_GET_STATUS' }, 5000);
          return true;
        } catch (e) {
          if (connection && sessionId) return true; // joined, only the status request failed
        }
      }
      connection = null;
      onSession('');
      update(idleState());
      return false;
    },

    // Resolves once sound is running, which is when local playback may stop.
    // A newer load() or stopMedia() makes the older one reject with AbortError.
    async load({ url, title, artist, image, live, time = 0 }) {
      const thisLoad = ++lastLoad;
      const checkNewest = () => { if (thisLoad !== lastLoad) throw new DOMException('Replaced', 'AbortError'); };
      // Without this the state could stay LOADING, the device need not report the failure as a status
      const fail = (e) => { update({ player: 'IDLE (ERROR)' }); throw e; };
      loadError = '';
      update({ player: 'LOADING', url, title, time, timeAt: Date.now(), duration: 0 });
      try {
        await send({
          type: 'LOAD',
          autoplay: true,
          currentTime: time,
          media: {
            contentId: url,
            contentType: 'audio/mpeg',
            streamType: live ? 'LIVE' : 'BUFFERED',
            metadata: { metadataType: 3, title, artist, images: [{ url: image }] }
          }
        });
      } catch (e) {
        checkNewest();
        fail(e);
      }
      // stopMedia() that came before this reply had no mediaSessionId to stop
      if (stoppedAt === lastLoad) sendMedia('STOP_MEDIA').catch(() => {});
      // The device answers LOAD before it plays, and a live stream reports PLAYING at 0 s and
      // then buffers for another 10 s. Only a moving currentTime proves there is sound.
      const deadline = Date.now() + 60000; // 128 kbps needs about 30 s
      while (Date.now() < deadline) {
        checkNewest();
        if (loadError) fail(new Error(loadError));
        // A speaker group leaves this request unanswered while it loads, so silence is not a failure.
        const reply = await send({ type: 'MEDIA_GET_STATUS' }, 5000).catch((e) => { if (!connection) throw e; });
        checkNewest();
        const media = reply?.status?.[0];
        if (media?.playerState === 'PLAYING' && media.currentTime > 0) return;
        if (media?.playerState === 'IDLE' && ['ERROR', 'CANCELLED'].includes(media.idleReason)) fail(new Error('Playback failed: ' + media.idleReason));
        await new Promise((r) => setTimeout(r, 1000));
      }
      fail(new Error('No sound within 60 s'));
    },

    play: () => sendMedia('PLAY'),
    pause: () => sendMedia('PAUSE'),
    seek(time) {
      update({ time, timeAt: Date.now() });
      return sendMedia('SEEK', { currentTime: time });
    },
    stopMedia() {
      stoppedAt = ++lastLoad;
      return sendMedia('STOP_MEDIA');
    },
    setVolume: (level) => send({ type: 'SET_VOLUME', volume: { level } }),
    setMuted: (muted) => send({ type: 'SET_VOLUME', volume: { muted } }),
    stop: () => send({ type: 'STOP' }) // ends the whole session
  };
}
