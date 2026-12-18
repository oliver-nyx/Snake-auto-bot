(function () {
  if (window.__vrWsHooked) return;
  window.__vrWsHooked = true;
  window.__vrPendingFrames = [];
  window.__vrBotReady = false;
  window.__vrDrainFrames = function () {
    if (!window.__vrOnWsMessage) return;
    const q = window.__vrPendingFrames;
    window.__vrPendingFrames = [];
    for (const d of q) {
      try { window.__vrOnWsMessage(d); } catch (_) {}
    }
  };
  const Orig = window.WebSocket;
  function Hooked(url, protocols) {
    const ws = protocols !== undefined ? new Orig(url, protocols) : new Orig(url);
    try { ws.binaryType = 'arraybuffer'; } catch (_) {}
    try {
      if (typeof url === 'string' && /token=|viper|game/i.test(url)) window.__vrGameWs = ws;
      else if (!window.__vrGameWs) window.__vrGameWs = ws;
    } catch (_) { window.__vrGameWs = ws; }
    ws.addEventListener('message', function (ev) {
      if (window.__vrOnWsMessage && window.__vrBotReady) {
        try { window.__vrOnWsMessage(ev.data); } catch (_) {}
      } else {
        window.__vrPendingFrames.push(ev.data);
        if (window.__vrPendingFrames.length > 12000) window.__vrPendingFrames.shift();
      }
    });
    // Steer by rewriting the client's own outgoing input frames (see the
    // shipped userscript's __vrPatchOutgoing). __vrRawSend bypasses the hook.
    const os = ws.send.bind(ws);
    ws.__vrRawSend = os;
    ws.send = function (d) {
      try { return os(window.__vrPatchOutgoing ? window.__vrPatchOutgoing(d) : d); }
      catch (_) { return os(d); }
    };
    return ws;
  }
  Hooked.prototype = Orig.prototype;
  Hooked.CONNECTING = Orig.CONNECTING;
  Hooked.OPEN = Orig.OPEN;
  Hooked.CLOSING = Orig.CLOSING;
  Hooked.CLOSED = Orig.CLOSED;
  window.WebSocket = Hooked;
})();