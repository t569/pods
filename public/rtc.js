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
  let typingTimer;

  /** The pod renders UTC — it has no idea where anyone is reading from. Every `<time>`
   *  carries its instant in `datetime`, so the reader's own clock goes on last. */
  const localise = (root) => {
    for (const stamp of root.querySelectorAll("time[datetime]")) {
      const at = new Date(stamp.dateTime);
      if (!isNaN(at)) {
        stamp.textContent = at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
      }
    }
  };

  document.body.addEventListener("htmx:oobAfterSwap", (e) => {
    localise(e.target);
    if (e.target.id === "peers") sync();
    // Follow the conversation. Lives here rather than in an hx-on:: attribute, which
    // htmx compiles with new Function and which would cost the CSP 'unsafe-eval'.
    if (e.target.id === "messages") e.target.lastElementChild?.scrollIntoView({ block: "nearest" });
    // The pod never sends a "stopped typing" frame — the line ages out here instead.
    if (e.target.id === "typing" && e.target.textContent.trim()) {
      clearTimeout(typingTimer);
      typingTimer = setTimeout(() => ($("typing").textContent = ""), 3500);
    }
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

  /** Toggling a track is local: nothing renegotiates, and the peer just sees silence.
   *  The icon is the state; the label is what pressing it would do, for a screen
   *  reader and for the tooltip. */
  const toggle = (button, kind, icons) => {
    button.addEventListener("click", () => {
      if (!local) return;
      const track = local.getTracks().find((t) => t.kind === kind);
      if (!track) return;
      track.enabled = !track.enabled;
      const off = !track.enabled;
      button.setAttribute("aria-pressed", String(off));
      button.textContent = off ? icons.off : icons.on;
      button.setAttribute("aria-label", off ? icons.offLabel : icons.onLabel);
      button.title = off ? icons.offLabel : icons.onLabel;
    });
  };

  // --- attachments ---------------------------------------------------------
  // Bytes go over HTTP, not the socket: the pod's channel is text, and a megabyte
  // through it would be a megabyte of WebSocket messages against the request budget.
  async function upload(blob, name) {
    const body = new FormData();
    body.append("file", blob, name);
    body.append("name", name);
    try {
      const res = await fetch(`${location.pathname}/upload`, { method: "POST", body });
      // The pod broadcasts the bubble itself; nothing to swap in from here.
      if (!res.ok) $("pod-error").textContent = await res.text();
    } catch {
      $("pod-error").textContent = "That file did not reach the pod.";
    }
  }

  /** ponytail: click to start, click again to stop. Press-and-hold is the phone
   *  gesture and needs pointer capture plus a cancel affordance for one saved click. */
  let recorder = null;
  async function voice(button) {
    if (recorder) return recorder.stop();
    // The button is the state: pressed the moment it is clicked, so the permission
    // round trip cannot be clicked through twice into two recorders.
    if (button.getAttribute("aria-pressed") === "true") return;
    button.setAttribute("aria-pressed", "true");
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch {
      button.setAttribute("aria-pressed", "false");
      $("pod-error").textContent = "No microphone available (or permission was refused).";
      return;
    }
    const chunks = [];
    recorder = new MediaRecorder(stream);
    recorder.ondataavailable = (e) => e.data.size && chunks.push(e.data);
    recorder.onstop = () => {
      stream.getTracks().forEach((t) => t.stop());
      recorder = null;
      button.setAttribute("aria-pressed", "false");
      if (chunks.length) upload(new Blob(chunks, { type: chunks[0].type }), "voice note.webm");
    };
    recorder.start();
  }

  document.addEventListener("DOMContentLoaded", () => {
    localise(document);
    $("video-join").addEventListener("click", () => (local ? leave() : start()));
    toggle($("video-mic"), "audio", { on: "🎤", off: "🔇", onLabel: "Mute", offLabel: "Unmute" });
    toggle($("video-cam"), "video", {
      on: "📹",
      off: "🚫",
      onLabel: "Camera off",
      offLabel: "Camera on",
    });

    const composer = $("composer");
    const input = composer.querySelector("input[name=message]");

    // One ping every couple of seconds, not one per keystroke: every socket message
    // is a billed DO request.
    let pinged = 0;
    input.addEventListener("input", () => {
      const now = Date.now();
      if (!input.value || !socket || now - pinged < 2000) return;
      pinged = now;
      socket.send(JSON.stringify({ typing: 1 }));
    });

    $("emoji").addEventListener("click", (e) => {
      const key = e.target.closest(".emoji-key");
      if (!key) return;
      input.value += key.dataset.emoji;
      $("emoji").open = false;
      input.focus();
    });

    $("attach").addEventListener("click", () => $("file").click());
    $("file").addEventListener("change", () => {
      const picked = $("file").files[0];
      if (picked) upload(picked, picked.name);
      $("file").value = ""; // so the same file twice still fires a change
    });

    $("voice").addEventListener("click", (e) => voice(e.currentTarget));

    $("invite").addEventListener("click", async () => {
      const url = location.origin + location.pathname;
      try {
        await navigator.clipboard.writeText(url);
        $("invite-note").textContent = "Invite link copied — anyone with it can join.";
      } catch {
        // No clipboard permission, or an insecure origin. Show it to copy by hand.
        $("invite-note").textContent = url;
      }
    });
  });
})();
