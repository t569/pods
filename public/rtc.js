// Video is peer to peer. The pod relays the handshake and never sees a frame of it.
//
// This shares the socket htmx already opened rather than dialling a second one:
// htmx:wsOpen hands over the wrapper to send on, and htmx:wsBeforeMessage lets us
// take the JSON frames off the wire before htmx tries to swap them as HTML.
(() => {
  const ICE = { iceServers: [{ urls: "stun:stun.cloudflare.com:3478" }] };

  const $ = (id) => document.getElementById(id);
  const me = () => $("me")?.dataset.peer;
  const note = (text) => ($("video-note").textContent = text);

  let socket = null;
  let local = null;
  /** peer id -> { pc, polite, makingOffer } */
  const peers = new Map();

  const send = (to, kind, payload) =>
    socket && socket.send(JSON.stringify({ signal: kind, to, payload: JSON.stringify(payload) }));

  document.body.addEventListener("htmx:wsOpen", (e) => {
    socket = e.detail.socketWrapper;
  });

  document.body.addEventListener("htmx:wsBeforeMessage", (e) => {
    const raw = e.detail.message;
    if (typeof raw !== "string" || raw[0] !== "{") return; // an HTML fragment; htmx's business
    let frame;
    try {
      frame = JSON.parse(raw);
    } catch {
      return;
    }
    if (!frame.signal) return;
    e.preventDefault(); // not HTML — keep it away from the swapper
    onSignal(frame).catch(() => note("A video connection failed."));
  });

  // The roster arrives as an out-of-band swap, so the element is replaced, not mutated.
  document.body.addEventListener("htmx:oobAfterSwap", (e) => {
    if (e.target.id === "peers") sync();
    // Follow the conversation. Lives here rather than in an hx-on:: attribute, which
    // htmx compiles with new Function and which would cost the CSP 'unsafe-eval'.
    if (e.target.id === "messages") e.target.lastElementChild?.scrollIntoView({ block: "nearest" });
  });

  document.body.addEventListener("htmx:wsAfterSend", (e) => {
    if (e.target.id === "composer") e.target.reset();
  });

  const roster = () => [...document.querySelectorAll("#peers li")].map((li) => li.dataset.peer);

  /** Follow the roster: call anyone new, forget anyone gone. */
  function sync() {
    if (!local) return;
    const now = roster();
    for (const id of now) if (!peers.has(id)) connect(id);
    for (const id of [...peers.keys()]) if (!now.includes(id)) drop(id);
  }

  function connect(id) {
    const existing = peers.get(id);
    if (existing) return existing;

    const pc = new RTCPeerConnection(ICE);
    // Deterministic and opposite on each end, so a glare is always resolved the same way.
    const state = { pc, polite: me() < id, makingOffer: false };
    peers.set(id, state);

    local.getTracks().forEach((track) => pc.addTrack(track, local));
    pc.onicecandidate = ({ candidate }) => candidate && send(id, "ice", candidate);
    pc.ontrack = ({ streams }) => (tile(id).srcObject = streams[0]);
    pc.onnegotiationneeded = async () => {
      try {
        state.makingOffer = true;
        await pc.setLocalDescription();
        send(id, "offer", pc.localDescription);
      } catch {
        note("Could not start a video connection.");
      } finally {
        state.makingOffer = false;
      }
    };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === "failed") pc.restartIce();
    };
    return state;
  }

  async function onSignal({ signal: kind, from, payload }) {
    if (kind === "bye") return drop(from);
    if (!local) return; // not in the call; an offer is nothing to us
    const state = connect(from);
    const { pc, polite } = state;
    const data = JSON.parse(payload);

    if (kind === "ice") {
      try {
        await pc.addIceCandidate(data);
      } catch {
        // A candidate for an offer we ignored. ICE copes.
      }
      return;
    }

    // Perfect negotiation: on a collision the impolite peer keeps its own offer.
    const collision = kind === "offer" && (state.makingOffer || pc.signalingState !== "stable");
    if (!polite && collision) return;
    if (collision) await pc.setLocalDescription({ type: "rollback" });

    await pc.setRemoteDescription(data);
    if (kind === "offer") {
      await pc.setLocalDescription();
      send(from, "answer", pc.localDescription);
    }
  }

  function tile(id) {
    let video = document.querySelector(`#tiles video[data-peer="${id}"]`);
    if (!video) {
      video = document.createElement("video");
      video.dataset.peer = id;
      video.autoplay = true;
      video.playsInline = true;
      video.setAttribute("aria-label", id === "me" ? "You" : "A peer");
      if (id === "me") video.muted = true; // never play your own audio back
      $("tiles").append(video);
    }
    return video;
  }

  function drop(id) {
    const state = peers.get(id);
    if (!state) return;
    state.pc.close();
    peers.delete(id);
    document.querySelector(`#tiles video[data-peer="${id}"]`)?.remove();
  }

  async function start() {
    // The server counts the mesh cap; this side just believes it.
    if ($("peers").dataset.full === "true") {
      note("Too many people here for video. Someone has to leave first.");
      return;
    }
    try {
      local = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
    } catch {
      // Also lands here on plain http, where the browser hides getUserMedia entirely.
      note("No camera or microphone available (or permission was refused).");
      return;
    }
    tile("me").srcObject = local;
    $("video-join").textContent = "Leave video";
    for (const button of [$("video-mic"), $("video-cam")]) button.hidden = false;
    sync();
  }

  function leave() {
    for (const id of [...peers.keys()]) {
      send(id, "bye", null);
      drop(id);
    }
    local.getTracks().forEach((track) => track.stop());
    local = null;
    $("tiles").replaceChildren();
    $("video-join").textContent = "Start video";
    for (const button of [$("video-mic"), $("video-cam")]) button.hidden = true;
    note("");
  }

  /** Toggling a track is local: nothing renegotiates, and the peer just sees silence. */
  const toggle = (button, kind, offLabel, onLabel) => {
    button.addEventListener("click", () => {
      if (!local) return;
      const track = local.getTracks().find((t) => t.kind === kind);
      if (!track) return;
      track.enabled = !track.enabled;
      button.setAttribute("aria-pressed", String(!track.enabled));
      button.textContent = track.enabled ? offLabel : onLabel;
    });
  };

  document.addEventListener("DOMContentLoaded", () => {
    $("video-join").addEventListener("click", () => (local ? leave() : start()));
    toggle($("video-mic"), "audio", "Mute", "Unmute");
    toggle($("video-cam"), "video", "Camera off", "Camera on");
  });
})();
