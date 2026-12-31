import RFB from "./novnc/core/rfb.js";

const $ = (id) => document.getElementById(id);
const VMS = {
  windows: { label: "Windows VM", name: "Windows 11 x64" },
};
// X11 keysyms
const KEY = {
  Escape: 0xff1b, Tab: 0xff09, Return: 0xff0d, BackSpace: 0xff08,
  Delete: 0xffff, Super_L: 0xffeb, Left: 0xff51, Up: 0xff52,
  Right: 0xff53, Down: 0xff54,
};

let currentVm = new URLSearchParams(location.search).get("vm");
if (!VMS[currentVm]) currentVm = "windows";
let status = null;
let rfb = null;
let busyAction = null;
let live = false; // connecting or connected: screen owns the stage
let sessionState = "off"; // off | connecting | connected
let toastTimer = null;
let busySince = 0;       // epoch ms when the current control action began
let busyTimer = null;    // 1s ticker: elapsed progress, never a silent wait
let lastError = "";      // sticky failure text until the next action
let connectTimer = null; // 20s connect timeout: no silent black screen
let statusInFlight = false; // polls must not overlap/out-of-order
let statusStale = "";       // last check failed; keep last good state
let wantReconnect = false;  // was connected, dropped (VM reboot?)
let wantAutoConnect = new URLSearchParams(location.search)
  .get("autoconnect") === "1"; // until first connect / manual exit
let reconnectUntil = 0;
let connectBusy = false; // claim phase must show progress, never a dead button
let autoConnectTries = 0;

function toast(msg, ms = 2600) {
  const el = $("toast");
  el.textContent = msg;
  el.classList.remove("hidden");
  requestAnimationFrame(() => el.classList.add("show"));
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.classList.remove("show");
    setTimeout(() => el.classList.add("hidden"), 300);
  }, ms);
}

function selectVm(vm, push = true) {
  if (vm === currentVm && status) { render(); return; }
  disconnect(false);
  currentVm = vm;
  if (push) {
    const url = new URL(location.href);
    url.searchParams.set("vm", vm);
    history.replaceState(null, "", url);
  }
  render();
}

function vmStatus() {
  return status && status.vms ? status.vms[currentVm] : null;
}

function render() {
  for (const vm of Object.keys(VMS)) {
    $("tab-" + vm).classList.toggle("active", vm === currentVm);
  }
  const pill = $("status-pill");
  const detail = $("status-detail");
  const s = vmStatus();
  const connected = !!rfb;
  document.body.classList.toggle("live", live);
  if (busyAction) {
    pill.className = "pill busy";
    pill.textContent = busyAction + "…";
  } else if (!s) {
    pill.className = "pill unknown";
    pill.textContent = "Checking…";
  } else if (s.running && s.vncListening) {
    pill.className = "pill running";
    pill.textContent = connected ? "Connected" : "Running · ready";
  } else if (s.running) {
    pill.className = "pill busy";
    pill.textContent = "Running · display starting";
  } else if (s.ssdPresent === false || s.vmxExists === false) {
    pill.className = "pill stopped";
    pill.textContent = "Stopped · external SSD not found";
  } else if (s.needsPassword) {
    pill.className = "pill stopped";
    pill.textContent = "Stopped · 🔒 password needed";
  } else {
    pill.className = "pill stopped";
    pill.textContent = "Stopped";
  }
  const prog = $("progress");
  if (busyAction) {
    const secs = Math.max(0, Math.round((Date.now() - busySince) / 1000));
    prog.classList.remove("hidden");
    // Honest bar: fills toward the 180s start budget, caps at 95%
    // until the VM actually reports running + VNC listening.
    $("progress-bar").style.width =
      Math.min(95, Math.round(secs / 180 * 100)) + "%";
    $("progress-text").textContent =
      busyAction + "… " + secs + "s (gives up at 180s)";
  } else {
    prog.classList.add("hidden");
  }
  detail.textContent = statusStale ? statusStale : lastError ? "⚠ " + lastError
    : status && status.error
    ? status.error
    : (s && (s.ssdPresent === false || s.vmxExists === false) && !s.running
        ? "Windows VM lives on the external SSD (Y:) — plug it into FREEHPGAMER, then Start"
        : (s && s.needsPassword && !s.running
        ? "Encrypted VM — its password must be stored on FREEHPGAMER before it can start from here"
        : (s ? s.name + " on FREEHPGAMER" : "")));
  const running = !!(s && s.running);
  $("btn-start").disabled = !!busyAction || running || (s && (s.ssdPresent === false || s.vmxExists === false));
  $("btn-suspend").disabled = !!busyAction || !running;
  $("btn-stop").disabled = !!busyAction || !running;
  $("btn-connect").disabled = !!busyAction || connectBusy || connected || !(s && s.vncListening);
  $("btn-connect").textContent = connected
    ? "Connected to " + VMS[currentVm].label
    : connectBusy ? "Connecting…"
               : (running ? "Connect to " + VMS[currentVm].label
               : "Start the VM, then Connect");
  // Rail is always up (right side, both orientations); only its
  // session tiles dim while disconnected. Panel/tabs hide via
  // body.live in CSS; a compact chip carries status over the screen.
  $("screen-wrap").classList.toggle("hidden", !live);
  for (const id of ["btn-keyboard", "btn-esc", "btn-tab", "btn-super",
                    "btn-cad", "btn-disconnect"]) {
    $(id).disabled = !live;
  }
  $("btn-rail-start").disabled = $("btn-start").disabled;
  $("btn-rail-suspend").disabled = $("btn-suspend").disabled;
  $("btn-rail-stop").disabled = $("btn-stop").disabled;
  const chip = $("status-chip");
  chip.classList.toggle("hidden", !live);
  chip.textContent = busyAction ? "● " + busyAction + "…"
    : sessionState === "connected"
      ? "● Connected · " + VMS[currentVm].label
      : "● Connecting…";
}

async function pollStatus() {
  if (statusInFlight) return;
  statusInFlight = true;
  try {
    const ctl = new AbortController();
    const to = setTimeout(() => ctl.abort(), 6000); // server answers from cache
    const res = await fetch("/api/status", { cache: "no-store", signal: ctl.signal });
    clearTimeout(to);
    const data = await res.json();
    // A failed/partial check must not erase a known-good running VM
    // (Andrew Dec 30: status jumped Running -> Stopped/Check failed
    // around a reboot/focus return and kicked him to the panel).
    if (data && data.vms && Object.keys(data.vms).length) {
      status = data; statusStale = ""; // server error text is already human
    } else if (!status) {
      status = { vms: {}, error: "Status check failed — retrying…" };
    } else statusStale = "status check hiccup — showing last known, retrying…";
  } catch (e) {
    if (!status) status = { vms: {}, error: "Status check failed — retrying…" };
    else statusStale = "status check hiccup — showing last known, retrying…";
  } finally { statusInFlight = false; }
  render();
  const s = vmStatus();
  if (!s) setTimeout(pollStatus, 1500); // first refresh still landing
  if (wantAutoConnect && !live && s && s.vncListening) {
    connect();
  }
  if (wantReconnect && !live && s && s.vncListening) {
    wantReconnect = false; connect();
  } else if (wantReconnect && Date.now() > reconnectUntil) {
    wantReconnect = false;
    lastError = "VM display did not come back within 2 minutes — tap Connect to retry.";
    render();
  }
}

async function control(action) {
  const label = { start: "Starting", stop: "Shutting down",
                  suspend: "Suspending", hardstop: "Force stopping" }[action];
  if (action === "stop" &&
      !confirm("Shut down " + VMS[currentVm].name + " cleanly?")) return;
  busyAction = label + " " + VMS[currentVm].label;
  busySince = Date.now();
  lastError = "";
  render();
  toast(busyAction + "… watch the progress bar", 4000);
  busyTimer = setInterval(() => { render(); pollStatus(); }, 1000);
  try {
    const res = await fetch("/api/control", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ vm: currentVm, action }),
    });
    const data = await res.json();
    if (!data.ok) {
      const tail = (data.output || "").trim().split("\n").pop() || "";
      throw new Error(data.error || tail || "control failed");
    }
    toast(VMS[currentVm].label + ": " + action + " done");
    if (action !== "start") disconnect(false);
  } catch (e) {
    lastError = e.message;
    toast("⚠ " + e.message, 9000);
  } finally {
    clearInterval(busyTimer); busyTimer = null;
    busyAction = null;
    await pollStatus();
    render();
    // Start succeeded and the display is up: go straight to it
    // instead of leaving a stopped-looking panel (or a black void).
    const s = vmStatus();
    if (action === "start" && !lastError && s && s.vncListening && !live) {
      connect();
    }
  }
}

function overlay(text) {
  const el = $("screen-overlay");
  if (text) {
    $("overlay-text").textContent = text;
    el.classList.remove("hidden");
  } else {
    el.classList.add("hidden");
  }
}

// Best-effort landscape lock (Android Chrome in fullscreen honors it;
// iOS Safari rejects it — the CSS-rotated stage in style.css is the
// real guarantee there, so a rejection is silent, never an error).
async function tryLockLandscape() {
  try {
    if (screen.orientation && screen.orientation.lock) {
      await screen.orientation.lock("landscape");
    }
  } catch (e) { /* CSS rotation covers it */ }
}
function unlockOrientation() {
  try {
    if (screen.orientation && screen.orientation.unlock) {
      screen.orientation.unlock();
    }
  } catch (e) { /* nothing locked */ }
}

async function connect() {
  if (rfb || live || connectBusy) return;
  connectBusy = true; lastError = ""; render();
  toast("Connecting to Windows VM…", 4000);
  // Switching tenants stops the other one now (Andrew Dec 30):
  // claim stops Android before Windows takes the PC.
  overlay("Switching to Windows — stopping Android if it is up…");
  try {
    const ctl = new AbortController();
    const claimTo = setTimeout(() => ctl.abort(), 20000);
    const claimRes = await fetch("/api/claim", {method: "POST", signal: ctl.signal});
    clearTimeout(claimTo);
    const claim = await claimRes.json();
    if (!claim.ok) {
      lastError = claim.detail +
        " — not connecting on top of it. Tap Connect to retry.";
      toast("⚠ " + lastError, 9000);
      connectBusy = false; render();
      return;
    }
  } catch (e) {
    lastError = "Could not check Android within 20s — not stacking Windows on it. Tap Connect to retry.";
    toast("⚠ " + lastError, 9000);
    connectBusy = false; render();
    return;
  }
  live = true; connectBusy = false;
  sessionState = "connecting";
  tryLockLandscape();
  overlay("Connecting to " + VMS[currentVm].label + "…");
  render(); // screen fills the stage immediately, before the socket
  const connectStart = Date.now();
  clearInterval(connectTimer);
  connectTimer = setInterval(() => {
    if (sessionState !== "connecting") { clearInterval(connectTimer); return; }
    const secs = Math.round((Date.now() - connectStart) / 1000);
    if (secs >= 20) {
      clearInterval(connectTimer);
      lastError = "Connect timed out after 20s — VM display did not answer. " +
        "Check the VM is running, then tap Connect to retry.";
      toast("⚠ " + lastError, 9000);
      disconnect(false);
      render();
    } else {
      overlay("Connecting to " + VMS[currentVm].label + "… " + secs +
              "s (gives up at 20s)");
    }
  }, 1000);
  let password = "";
  try {
    const res = await fetch("/api/session", { cache: "no-store" });
    password = (await res.json()).password || "";
  } catch (e) { /* RFB will prompt-fail visibly if password is required */ }
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const url = proto + "//" + location.host + "/websockify?vm=" + currentVm;
  rfb = new RFB($("screen"), url, { credentials: { password } });
  rfb.scaleViewport = true;
  // Ask the guest to resize its desktop to the stage (window minus the
  // right rail) so the stream fills it instead of letterboxing inside
  // an invisible black border (Andrew Dec 30). If VMware refuses, the
  // visible canvas edge + dot cursor below keep the boundary honest.
  rfb.resizeSession = true;
  rfb.clipViewport = false;
  rfb.showDotCursor = true; // mouse must never vanish over the canvas
  rfb.background = "#23232e"; // letterbox visibly not-the-desktop
  rfb.addEventListener("connect", () => {
    clearInterval(connectTimer);
    lastError = "";
    sessionState = "connected"; autoConnectTries = 0;
    // RFB "connect" precedes the first frame; a black rectangle with
    // no words reads as broken. Hold the overlay until pixels land
    // (or 8s, for a genuinely black guest screen).
    overlay("Connected — waiting for the first picture…");
    const t0 = Date.now();
    const frameWait = setInterval(() => {
      const cv = document.querySelector("#screen canvas");
      let lit = false;
      if (cv && cv.width > 0 && cv.height > 0) {
        try {
          const px = cv.getContext("2d", { willReadFrequently: true })
            .getImageData(0, 0, Math.min(cv.width, 64),
                          Math.min(cv.height, 64)).data;
          for (let i = 0; i < px.length; i += 16) {
            if (px[i] > 12 || px[i + 1] > 12 || px[i + 2] > 12) {
              lit = true; break;
            }
          }
        } catch (e) { lit = true; }
      }
      if (lit || Date.now() - t0 > 8000 || sessionState !== "connected") {
        clearInterval(frameWait); overlay(null);
      }
    }, 400);
    tryLockLandscape();
    toast("Connected — desktop fills the window, controls on the right");
    const cv0 = document.querySelector("#screen canvas"); if (cv0) { cv0.tabIndex = 0; cv0.focus({preventScroll:true}); }
    render();
  });
  rfb.addEventListener("disconnect", (e) => {
    clearInterval(connectTimer);
    const clean = e.detail && e.detail.clean;
    rfb = null;
    live = false;
    sessionState = "off";
    unlockOrientation();
    overlay(null);
    if (!clean || autoConnectTries < 2) {
      autoConnectTries++;
      // VM reboot (install restarts) drops VNC; reconnect by itself
      // when display returns instead of dumping to panel.
      wantReconnect = true; reconnectUntil = Date.now() + 120000;
      lastError = "Display connection dropped before it became interactive — reconnecting automatically…";
      toast(lastError, 6000);
      const iv = setInterval(() => {
        if (!wantReconnect || live) { clearInterval(iv); return; }
        pollStatus();
      }, 3000);
    }
    render();
    pollStatus();
  });
  rfb.addEventListener("securityfailure", (e) => {
    toast("⚠ VNC security failure: " + (e.detail.reason || e.detail.status), 5000);
  });
  render();
}

function disconnect(notify = true) {
  wantReconnect = false;
  wantAutoConnect = false;
  live = false;
  sessionState = "off";
  unlockOrientation();
  if (rfb) {
    const old = rfb;
    rfb = null;
    try { old.disconnect(); } catch (e) { /* already gone */ }
    if (notify) toast("Disconnected");
  }
  overlay(null);
  render();
}

// iOS software keyboard: focus a hidden textarea and forward typed keys.
const kbd = $("kbd-capture");
let kbdValue = "";
kbd.addEventListener("input", () => {
  if (!rfb) return;
  const val = kbd.value;
  if (val.length < kbdValue.length) {
    for (let i = 0; i < kbdValue.length - val.length; i++) {
      rfb.sendKey(KEY.BackSpace, "Backspace");
    }
  } else {
    for (const ch of val.slice(kbdValue.length)) {
      if (ch === "\n") rfb.sendKey(KEY.Return, "Enter");
      else rfb.sendKey(ch.codePointAt(0), "");
    }
  }
  kbdValue = val;
  if (kbdValue.length > 200) { kbd.value = ""; kbdValue = ""; }
});
kbd.addEventListener("keydown", (e) => {
  if (!rfb) return;
  const map = { Enter: KEY.Return, Backspace: KEY.BackSpace, Tab: KEY.Tab,
                Escape: KEY.Escape, ArrowLeft: KEY.Left, ArrowUp: KEY.Up,
                ArrowRight: KEY.Right, ArrowDown: KEY.Down, Delete: KEY.Delete };
  if (map[e.key] && e.key !== "Backspace") {
    e.preventDefault();
    rfb.sendKey(map[e.key], e.code || "");
  }
});

$("tab-windows").addEventListener("click", () => selectVm("windows"));
$("btn-start").addEventListener("click", () => control("start"));
$("btn-suspend").addEventListener("click", () => control("suspend"));
$("btn-stop").addEventListener("click", () => control("stop"));
$("btn-connect").addEventListener("click", connect);
$("btn-disconnect").addEventListener("click", () => disconnect(true));
$("btn-rail-start").addEventListener("click", () => control("start"));
$("btn-rail-suspend").addEventListener("click", () => control("suspend"));
$("btn-rail-stop").addEventListener("click", () => control("stop"));
$("btn-keyboard").addEventListener("click", () => {
  kbd.value = ""; kbdValue = "";
  kbd.focus();
  toast("Keyboard up — typing goes to the VM");
});
$("btn-fullscreen").addEventListener("click", async () => {
  // Fullscreen the whole page, not just the screen, so the rail
  // stays on the right; then ask for the landscape lock (only
  // honored inside fullscreen on Android Chrome).
  try {
    if (document.fullscreenElement) {
      await document.exitFullscreen();
    } else {
      try {
        await document.documentElement.requestFullscreen(
          { navigationUI: "hide" });
      } catch (e) {
        await document.documentElement.requestFullscreen();
      }
      await tryLockLandscape();
    }
  } catch (e) {
    // iPhone Safari has no element fullscreen; the rotated stage
    // already gives a full-size landscape desktop there.
    toast("Fullscreen isn't available here — the desktop is already full-size landscape");
  }
  rescaleSoon();
});

// Rotation / resize / software-keyboard viewport changes: noVNC's
// ResizeObserver watches the (unrotated) layout box, and the
// portrait<->landscape layout box barely changes by design, so also
// nudge the scaler explicitly. Re-setting scaleViewport re-runs
// noVNC's _updateScale against the current stage size.
let rescaleQueued = false;
function rescaleSoon() {
  if (rescaleQueued) return;
  rescaleQueued = true;
  requestAnimationFrame(() => {
    rescaleQueued = false;
    if (rfb) rfb.scaleViewport = true;
  });
}
window.addEventListener("resize", rescaleSoon);
window.addEventListener("orientationchange", rescaleSoon);
if (window.visualViewport) {
  window.visualViewport.addEventListener("resize", rescaleSoon);
}
document.addEventListener("fullscreenchange", () => {
  if (document.fullscreenElement) tryLockLandscape();
  rescaleSoon();
});
$("btn-esc").addEventListener("click", () => rfb && rfb.sendKey(KEY.Escape, "Escape"));
$("btn-tab").addEventListener("click", () => rfb && rfb.sendKey(KEY.Tab, "Tab"));
$("btn-super").addEventListener("click", () => rfb && rfb.sendKey(KEY.Super_L, "MetaLeft"));
$("btn-cad").addEventListener("click", () => rfb && rfb.sendCtrlAltDel());

render();
pollStatus(); // autoconnect fires inside pollStatus when status lands
setInterval(pollStatus, 8000);

// Unfocused-window keepalive (Andrew Dec 30, 2026): while another app
// is in front, Safari throttles this page and the VM picture can look
// frozen even though the VM is fine. Nudge the VNC server for fresh
// pixels every 2s while blurred/hidden, and pull one full refresh the
// moment focus returns so there is no stale-frame catch-up lag.
setInterval(() => {
  if (rfb && sessionState === "connected" &&
      (document.hidden || !document.hasFocus())) {
    rfb.requestFramebufferUpdate(true);
  }
}, 2000);
function refreshOnReturn() {
  if (rfb && sessionState === "connected" && !document.hidden) {
    rfb.requestFramebufferUpdate(false);
  }
}
window.addEventListener("focus", () => { refreshOnReturn(); pollStatus(); });
document.addEventListener("visibilitychange", refreshOnReturn);
