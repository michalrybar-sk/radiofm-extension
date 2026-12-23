// The browser's device picker takes focus, which closes the toolbar popup and cancels start().
// This window only picks the device, offscreen.js then takes the session over.
const connectBtn = document.getElementById('castConnect');
const statusEl   = document.getElementById('castStatus');
let session = '', handedOver = false;

const sender = createCastSender({ onSession: id => { session = id; } });

function show(text, isError) {
  statusEl.textContent = text;
  statusEl.classList.toggle('error', !!isError);
  connectBtn.disabled = !isError && !!text;
}

connectBtn.addEventListener('click', async () => {
  show('Vyber zariadenie…');
  try {
    await sender.connect();
  } catch (e) {
    if (e.name === 'NotAllowedError') show('');   // user closed the picker
    else show('Zariadenie sa nepodarilo spustiť, skús to znova.', true);
    return;
  }
  show('Pripájam…');
  handedOver = true;
  chrome.runtime.sendMessage({ action: 'CAST_JOIN', session }, () => { void chrome.runtime.lastError; });
});

chrome.runtime.onMessage.addListener(msg => {
  if (!handedOver || msg.type !== 'STATE' || !msg.cast) return;
  if (msg.cast.status === 'connected') window.close();
  else if (msg.cast.error) {
    handedOver = false;
    sender.stop().catch(() => {});
    show(msg.cast.error, true);
  }
});

if (typeof PresentationRequest === 'undefined') { show('Tento prehliadač prehrávanie na zariadení nepodporuje.', true); connectBtn.disabled = true; }
