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
let claimDone = false; // Android already verified stopped this session
let autoConnectTries = 0;
let pctFloor = 0; // progress never runs backward within an attempt
let connectedSince = 0;
let snapBusy = false;    // snapshot create/restore/delete in flight
let dialogResolve = null;
let clipSync = localStorage.getItem("vmClipboardSync") !== "0";
let clipPendingGuest = ""; // guest text waiting for focus to write locally
let clipLastSent = "";     // avoid echo loops guest<->local
let audioRetries = 0;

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

// Milestone stages for the load bar. Returns {pct, stage}.
// Andrew Jan 1, 2027: the bar jumped to 50% and stayed there. The old
// creep was a function of TOTAL elapsed seconds with a 50% cap in the
// powering-on stage, so it saturated in ~30s and sat flat, then jumped
// when the stage changed. Now each stage creeps from wherever the bar
// actually is when the stage begins, toward that stage's cap, over the
// time spent IN the stage -- gradual, monotonic, never flat-then-jump,
// and never claiming the next milestone early.
let progPhase = "", progPhaseSince = 0, progPhaseBase = 0;
function loadPhase() {
  const s = vmStatus();
  if (sessionState === "connected")
    return { key: "connected", cap: 100, tau: 1, stage: "first picture" };
  if (live || connectBusy)
    return { key: "connecting", cap: 96, tau: 9, stage: "connecting to display" };
  if (s && s.running && s.vncListening)
    return { key: "display", cap: 84, tau: 11, stage: "display up, connecting" };
  if (s && s.running)
    return { key: "running", cap: 68, tau: 15, stage: "VM running, display starting" };
  return { key: "powering", cap: 45, tau: 20, stage: "powering on" };
}

function loadProgress(secs) {
  const ph = loadPhase();
  if (ph.key === "connected") { pctFloor = 100; progPhase = ph.key; return { pct: 100, stage: ph.stage }; }
  const now = Date.now();
  if (ph.key !== progPhase) {
    progPhase = ph.key;
    progPhaseSince = now;
    progPhaseBase = pctFloor;
  }
  const inPhase = Math.max(0, (now - progPhaseSince) / 1000);
  const pct = Math.round(
    progPhaseBase + (ph.cap - progPhaseBase) * (1 - Math.exp(-inPhase / ph.tau)));
  pctFloor = Math.max(pctFloor, Math.min(ph.cap, pct));
  return { pct: pctFloor, stage: ph.stage };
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
    // Stage-calibrated bar (Andrew Dec 30: old bar filled toward a
    // 180s budget, so a fast ~15s boot sat at 5-10% then BOOM done).
    // Percent now tracks real milestones -- request sent, VM
    // running, display listening, first frame -- with a gentle
    // time-based creep inside each stage, so fast loads look fast
    // and slow loads never fake completion.
    const { pct, stage } = loadProgress(secs);
    $("progress-bar").style.width = pct + "%";
    $("progress-text").textContent =
      busyAction + "… " + stage + " · " + pct + "% · " + secs + "s";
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
  $("btn-snapshot").disabled = !!busyAction || snapBusy || (s && (s.ssdPresent === false || s.vmxExists === false));
  $("btn-restore").disabled = !!busyAction || snapBusy;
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
  $("btn-rail-snapshot").disabled = $("btn-snapshot").disabled;
  $("btn-rail-restore").disabled = $("btn-restore").disabled;
  $("btn-rail-stop").disabled = $("btn-stop").disabled;
  const chip = $("status-chip");
  chip.classList.toggle("hidden", !live);
  chip.textContent = busyAction ? "● " + busyAction + "…"
    : sessionState === "connected"
      ? "● Connected · " + VMS[currentVm].label
      : sessionState === "reconnecting"
      ? "● Reconnecting… " +
        loadProgress(Math.max(0, Math.round((Date.now() - busySince) / 1000))).pct + "%"
      : "● Connecting… " +
        loadProgress(Math.max(0, Math.round((Date.now() - busySince) / 1000))).pct + "%";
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
  if (wantReconnect && !rfb && s && s.vncListening) {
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
  pctFloor = 0; progPhase = "";
  lastError = "";
  render();
  toast(busyAction + "… watch the progress bar", 4000);
  let busyTicks = 0;
  busyTimer = setInterval(() => {
    render();
    if (++busyTicks % 2 === 0) pollStatus();
  }, 500);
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
    if (action === "start") {
      const took = Math.round((Date.now() - busySince) / 1000);
      toast(took <= 25
        ? "Resumed saved session — no boot screen, it picked up where it left off"
        : VMS[currentVm].label + " booted in " + took + "s", 6000);
    } else toast(VMS[currentVm].label + ": " + action + " done");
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
  if (rfb || connectBusy) return;
  if (live && sessionState === "connected") return;
  connectBusy = true; lastError = ""; if (sessionState !== "reconnecting") { busySince = Date.now(); pctFloor = 0; progPhase = ""; } render();
  toast("Connecting to Windows VM…", 4000);
  // Switching tenants stops the other one now (Andrew Dec 30):
  // claim stops Android before Windows takes the PC.
  // Auto-reconnects (VM reboot/display drop) must not re-claim:
  // Android was already verified stopped, and a slow agent probe
  // otherwise toasts a scary Android error over a healthy Windows
  // window (Andrew Dec 30). Claim again only if VM is not running.
  const vmRunning = status && status.vms &&
    status.vms[currentVm] && status.vms[currentVm].running;
  if (!(claimDone && vmRunning)) {
  overlay("Switching to Windows — stopping Android if it is up…");
  try {
    const ctl = new AbortController();
    const claimTo = setTimeout(() => ctl.abort(), 20000);
    const claimRes = await fetch("/api/claim", {method: "POST", signal: ctl.signal});
    clearTimeout(claimTo);
    const claim = await claimRes.json();
    if (claim.ok) claimDone = true;
    if (!claim.ok) {
      lastError = claim.detail +
        " — not connecting on top of it. Tap Connect to retry.";
      toast("⚠ " + lastError, 9000);
      connectBusy = false; render();
      return;
    }
  } catch (e) {
    lastError = "Could not verify Android is stopped within 20s — not stacking Windows on it. Tap Connect to retry.";
    toast("⚠ " + lastError, 9000);
    connectBusy = false; render();
    return;
  }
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
    sessionState = "connected"; connectedSince = Date.now();
    setTimeout(() => { if (sessionState === "connected" &&
      Date.now() - connectedSince >= 30000) autoConnectTries = 0; }, 31000);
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
    if (audioWant && !audioOn) audioStart();
    const cv0 = document.querySelector("#screen canvas"); if (cv0) { cv0.tabIndex = 0; cv0.focus({preventScroll:true}); }
    render();
  });
  rfb.addEventListener("disconnect", (e) => {
    clearInterval(connectTimer);
    const clean = e.detail && e.detail.clean;
    rfb = null;
    if ((!clean || autoConnectTries < 2) && autoConnectTries < 5) {
      autoConnectTries++;
      // Calm reconnect (Jan 1 2027 flashing loop): keep the stage and
      // last picture up, one overlay + one chip, no panel flip, no
      // toast spam, progress floor held. Cap tries so a dead display
      // ends in a truthful stopped state, not an infinite cycle.
      live = true;
      sessionState = "reconnecting";
      wantReconnect = true; reconnectUntil = Date.now() + 120000;
      overlay("Connection dropped — reconnecting…");
      if (autoConnectTries === 1) toast("Connection dropped — reconnecting…", 4000);
      const iv = setInterval(() => {
        if (!wantReconnect || rfb) { clearInterval(iv); return; }
        pollStatus();
      }, 3000);
    } else {
      live = false;
      sessionState = "off";
      unlockOrientation();
      overlay(null);
      if (!clean) {
        lastError = "Display connection kept dropping — stopped reconnecting. Tap Connect to retry.";
        toast("⚠ " + lastError, 9000);
      }
    }
    render();
    pollStatus();
  });
  rfb.addEventListener("clipboard", (e) => {
    const text = (e.detail && e.detail.text) || "";
    if (!clipSync || !text || text === clipLastSent) return;
    clipPendingGuest = text;
    clipWriteLocal(text);
  });
  rfb.addEventListener("securityfailure", (e) => {
    toast("⚠ VNC security failure: " + (e.detail.reason || e.detail.status), 5000);
  });
  render();
}

function disconnect(notify = true) {
  if (typeof setEdgeMode === "function" && edgeMode) setEdgeMode(false);
  if (typeof audioStop === "function") audioStop(audioWant);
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
$("btn-snapshot").addEventListener("click", openSnapshotDialog);
$("btn-restore").addEventListener("click", toggleRestoreMenu);
$("btn-stop").addEventListener("click", () => control("stop"));
$("btn-connect").addEventListener("click", connect);
$("btn-disconnect").addEventListener("click", () => disconnect(true));
$("btn-rail-snapshot").addEventListener("click", openSnapshotDialog);
$("btn-rail-restore").addEventListener("click", toggleRestoreMenu);
// Desktop: hovering Restore opens the snapshot picker (Andrew Dec 30);
// it stays open while the pointer is over the menu itself.
for (const id of ["btn-rail-restore", "btn-restore"]) {
  $(id).addEventListener("mouseenter", () => {
    if (window.matchMedia("(hover: hover)").matches) openRestoreMenu();
  });
}
$("restore-menu").addEventListener("mouseleave", () => {
  if (window.matchMedia("(hover: hover)").matches) closeRestoreMenu();
});
document.addEventListener("click", (e) => {
  if (!$("restore-menu").classList.contains("hidden") &&
      !$("restore-menu").contains(e.target) &&
      e.target.closest("#btn-restore, #btn-rail-restore") === null) {
    closeRestoreMenu();
  }
});
$("btn-rail-stop").addEventListener("click", () => control("stop"));
$("btn-keyboard").addEventListener("click", () => {
  kbd.value = ""; kbdValue = "";
  kbd.focus();
  toast("Keyboard up — typing goes to the VM");
});
$("btn-fullscreen").addEventListener("click", async () => {
  setEdgeMode(!edgeMode);
  toast(edgeMode
    ? "Edge-to-edge: nav floats over the desktop — tap Full again to bring it back"
    : "Edge-to-edge off — nav bar back", 3600);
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
    // iPhone Safari has no element fullscreen; edge mode above is
    // the reclaim there (Aero floats its nav, rail floats here).
  }
  rescaleSoon();
});

// Rotation / resize / software-keyboard viewport changes: noVNC's
// ResizeObserver watches the (unrotated) layout box, and the
// portrait<->landscape layout box barely changes by design, so also
// nudge the scaler explicitly. Re-setting scaleViewport re-runs
// noVNC's _updateScale against the current stage size.
let rescaleQueued = false;
let lastStageBox = "";
function rescaleSoon() {
  if (rescaleQueued) return;
  rescaleQueued = true;
  requestAnimationFrame(() => {
    rescaleQueued = false;
    if (!rfb) return;
    // Only rescale on a real size change (Jan 1 2027 flash): focus
    // switches fire resize/visualViewport events with the same box,
    // and re-setting scaleViewport repainted the whole canvas.
    const el = $("screen-wrap");
    const box = el.clientWidth + "x" + el.clientHeight;
    if (box === lastStageBox) return;
    lastStageBox = box;
    rfb.scaleViewport = true;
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


// --- Snapshots (Andrew Dec 30, 2026) ----------------------------------
// Take Snapshot sits where Start was on the rail (Start is useless
// once connected); Restore is the turn-arrow tile where Suspend was.
// Dialogs overlay inside this window; progress is elapsed-truthful.
function defaultSnapshotName() {
  const d = new Date();
  const mon = d.toLocaleString("en-US", { month: "short" });
  let h = d.getHours(); const ap = h >= 12 ? "PM" : "AM"; h = h % 12 || 12;
  const m = String(d.getMinutes()).padStart(2, "0");
  return "Snapshot " + mon + " " + d.getDate() + " " + h + m + ap;
}

function showDialog({ title, body, inputValue = null, confirmLabel }) {
  $("dialog-title").textContent = title;
  $("dialog-body").textContent = body;
  const input = $("dialog-input");
  input.classList.toggle("hidden", inputValue === null);
  if (inputValue !== null) input.value = inputValue;
  $("dialog-confirm").textContent = confirmLabel;
  $("dialog-confirm").disabled = false;
  $("dialog-cancel").disabled = false;
  $("dialog-progress").classList.add("hidden");
  $("dialog-backdrop").classList.remove("hidden");
  if (inputValue !== null) { input.focus(); input.select(); }
  return new Promise((resolve) => { dialogResolve = resolve; });
}
function closeDialog(value) {
  $("dialog-backdrop").classList.add("hidden");
  if (dialogResolve) { dialogResolve(value); dialogResolve = null; }
}
$("dialog-cancel").addEventListener("click", () => closeDialog(null));
$("dialog-confirm").addEventListener("click", () => {
  const input = $("dialog-input");
  closeDialog(input.classList.contains("hidden") ? true : input.value.trim());
});
$("dialog-input").addEventListener("keydown", (e) => {
  if (e.key === "Enter") $("dialog-confirm").click();
  if (e.key === "Escape") closeDialog(null);
});

async function snapshotOp(op, name, verbLabel) {
  snapBusy = true; render();
  const t0 = Date.now();
  const prog = $("dialog-progress");
  prog.classList.remove("hidden");
  $("dialog-confirm").disabled = true;
  $("dialog-cancel").disabled = true;
  const tick = () => {
    const secs = Math.round((Date.now() - t0) / 1000);
    // Milestone-free operation: creep toward 95% on the measured
    // scale (running snapshot of 8GB RAM to the external SSD took
    // 4m06s on Dec 30), never claiming done before VMware says so.
    const pct = Math.round(8 + 87 * (1 - Math.exp(-secs / 110)));
    $("dialog-progress-bar").style.width = pct + "%";
    $("dialog-progress-text").textContent =
      verbLabel + "… " + pct + "% · " + secs + "s (a running snapshot takes ~4 min)";
  };
  tick();
  const iv = setInterval(tick, 1000);
  try {
    const res = await fetch("/api/snapshot", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ op, name }),
    });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || "snapshot failed");
    $("dialog-progress-bar").style.width = "100%";
    $("dialog-progress-text").textContent = verbLabel + "… done";
    return true;
  } catch (e) {
    lastError = e.message;
    toast("⚠ " + e.message, 9000);
    return false;
  } finally {
    clearInterval(iv);
    snapBusy = false;
    render(); pollStatus();
  }
}

async function openSnapshotDialog() {
  if (snapBusy || busyAction) return;
  closeRestoreMenu();
  const name = await showDialog({
    title: "📸 Take Snapshot",
    body: "Save the Windows VM exactly as it is right now — desktop, " +
          "open apps, everything — so Restore can bring this moment back.",
    inputValue: defaultSnapshotName(),
    confirmLabel: "Take Snapshot",
  });
  if (!name) return;
  if (!/^[A-Za-z0-9][A-Za-z0-9 _.\-]{0,63}$/.test(name)) {
    toast("⚠ Name: letters, numbers, spaces, dots, dashes (max 64)", 7000);
    return;
  }
  // Reopen as a progress dialog (showDialog resolved on confirm).
  $("dialog-title").textContent = "📸 Take Snapshot";
  $("dialog-body").textContent = "Saving “" + name + "”…";
  $("dialog-input").classList.add("hidden");
  $("dialog-backdrop").classList.remove("hidden");
  const ok = await snapshotOp("create", name, "Taking snapshot");
  closeDialog(null);
  if (ok) toast("📸 Snapshot “" + name + "” saved");
}

async function fetchSnapshots() {
  const res = await fetch("/api/snapshots", { cache: "no-store" });
  const data = await res.json();
  if (!data.ok) throw new Error(data.error || "could not list snapshots");
  return data.snapshots || [];
}

async function openRestoreMenu() {
  const menu = $("restore-menu");
  menu.innerHTML = "<h3>Restore snapshot</h3>" +
    '<p class="restore-empty">Loading…</p>';
  menu.classList.remove("hidden");
  let names;
  try { names = await fetchSnapshots(); }
  catch (e) {
    menu.innerHTML = "<h3>Restore snapshot</h3>" +
      '<p class="restore-empty">⚠ ' + e.message + "</p>";
    return;
  }
  if (!names.length) {
    menu.innerHTML = "<h3>Restore snapshot</h3>" +
      '<p class="restore-empty">No snapshots yet — Take Snapshot first.</p>';
    return;
  }
  menu.innerHTML = "<h3>Restore snapshot</h3>";
  for (const name of names) {
    const row = document.createElement("div");
    row.className = "restore-item";
    const pick = document.createElement("button");
    pick.className = "restore-pick"; pick.textContent = "↩ " + name;
    pick.addEventListener("click", () => confirmRestore(name));
    const del = document.createElement("button");
    del.className = "restore-del"; del.textContent = "✕";
    del.title = "Delete snapshot"; del.setAttribute("aria-label",
      "Delete snapshot " + name);
    del.addEventListener("click", () => confirmDelete(name));
    row.append(pick, del);
    menu.append(row);
  }
}
function closeRestoreMenu() { $("restore-menu").classList.add("hidden"); }
function toggleRestoreMenu() {
  if ($("restore-menu").classList.contains("hidden")) openRestoreMenu();
  else closeRestoreMenu();
}

async function confirmRestore(name) {
  closeRestoreMenu();
  const yes = await showDialog({
    title: "↩ Restore snapshot",
    body: "Restore “" + name + "”? The VM goes back to exactly that " +
          "moment. Anything changed since then is replaced.",
    confirmLabel: "Restore",
  });
  if (!yes) return;
  $("dialog-title").textContent = "↩ Restore snapshot";
  $("dialog-body").textContent = "Restoring “" + name + "”…";
  $("dialog-backdrop").classList.remove("hidden");
  const wasLive = live;
  if (wasLive) disconnect(false);
  const ok = await snapshotOp("revert", name, "Restoring snapshot");
  closeDialog(null);
  if (ok) {
    toast("↩ Restored “" + name + "”");
    await pollStatus();
    const s = vmStatus();
    if (s && s.vncListening && !live) connect();
  }
}

async function confirmDelete(name) {
  closeRestoreMenu();
  const yes = await showDialog({
    title: "Delete snapshot",
    body: "Delete “" + name + "”? This restore point goes away for good.",
    confirmLabel: "Delete",
  });
  if (!yes) return;
  $("dialog-title").textContent = "Delete snapshot";
  $("dialog-body").textContent = "Deleting “" + name + "”…";
  $("dialog-backdrop").classList.remove("hidden");
  const ok = await snapshotOp("delete", name, "Deleting snapshot");
  closeDialog(null);
  if (ok) toast("Snapshot “" + name + "” deleted");
}


// --- Shared clipboard (Andrew Jan 1, 2027) ---------------------------
// Guest copy -> local clipboard, local copy -> guest, over VNC's
// clipboard channel (VMware Tools in the guest). Browsers gate
// clipboard reads behind permission/focus, so: guest text writes
// immediately when focused, else on return; local text syncs on
// focus return and on paste (Ctrl/Cmd+V into the VM). Clip tile
// toggles sync; nothing is stored server-side.
function clipRender() {
  const b = $("btn-clipboard");
  if (b) b.setAttribute("aria-pressed", clipSync ? "true" : "false");
}
async function clipWriteLocal(text) {
  if (!text || !navigator.clipboard || !navigator.clipboard.writeText) return;
  try {
    await navigator.clipboard.writeText(text);
    if (clipPendingGuest === text) clipPendingGuest = "";
    clipLastSent = text;
  } catch (e) { /* needs focus; clipOnReturn retries */ }
}
let clipSeq = 0, clipGuestAlive = false;
async function clipPostBrowser(text) {
  try {
    const r = await fetch("/api/clipboard", { method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text, source: "browser" }) });
    const d = await r.json();
    clipSeq = d.seq; clipGuestAlive = !!d.guest_alive;
  } catch (e) { /* bridge hiccup; paste typing still works */ }
}
setInterval(async () => {
  if (!clipSync || !live) return;
  try {
    const d = await (await fetch("/api/clipboard", { cache: "no-store" })).json();
    clipGuestAlive = !!d.guest_alive;
    if (d.seq > clipSeq) {
      clipSeq = d.seq;
      if (d.source === "guest" && d.text && d.text !== clipLastSent) {
        clipPendingGuest = d.text;
        clipWriteLocal(d.text);
      }
    }
  } catch (e) { /* retry next tick */ }
}, 2000);
function clipTypeIntoGuest(text) {
  // VMware VNC has no clipboard channel: typing is the honest
  // fallback when the guest agent is not answering.
  // Andrew Jan 1, 2027: typed PowerShell arrived mangled ($ -> 4,
  // : -> ;, " -> ') because sendKey with a shifted keysym alone does
  // not press Shift in the guest. Send Shift+base-key explicitly for
  // every shifted character (US layout, verified in the guest).
  const SHIFTED = {
    "!": "1", "@": "2", "#": "3", "$": "4", "%": "5", "^": "6",
    "&": "7", "*": "8", "(": "9", ")": "0", "_": "-", "+": "=",
    "{": "[", "}": "]", "|": "\\", ":": ";", '"': "'", "<": ",",
    ">": ".", "?": "/", "~": "`",
  };
  for (const ch of text.slice(0, 4000)) {
    if (ch === "\n") { rfb.sendKey(KEY.Return, "Enter"); continue; }
    if (ch === "\t") { rfb.sendKey(KEY.Tab, "Tab"); continue; }
    let base = ch, shift = false;
    if (SHIFTED[ch]) { base = SHIFTED[ch]; shift = true; }
    else if (ch >= "A" && ch <= "Z") { base = ch.toLowerCase(); shift = true; }
    if (shift) rfb.sendKey(0xffe1, "ShiftLeft", true);
    rfb.sendKey(base.codePointAt(0), "");
    if (shift) rfb.sendKey(0xffe1, "ShiftLeft", false);
  }
}
async function clipReadLocal() {
  if (!clipSync || !rfb || sessionState !== "connected") return;
  if (!navigator.clipboard || !navigator.clipboard.readText) return;
  try {
    const text = await navigator.clipboard.readText();
    if (text && text !== clipLastSent) {
      clipLastSent = text;
      // Bridge only: the guest agent sets the guest clipboard.
      // clipboardPasteFrom ALSO landed via VMware, doubling pastes
      // (Andrew Jan 1: guestcopy42guestcopy42 in Notepad).
      clipPostBrowser(text);
    }
  } catch (e) { /* permission not granted yet; paste path still works */ }
}
function clipOnReturn() {
  if (!clipSync) return;
  if (clipPendingGuest) clipWriteLocal(clipPendingGuest);
  else clipReadLocal();
}
let clipLastPasteAt = 0, clipLastPasteText = "";
document.addEventListener("paste", (e) => {
  if (!clipSync || !live || !rfb) return;
  const text = e.clipboardData && e.clipboardData.getData("text");
  if (!text) return;
  e.preventDefault();
  // One paste, one delivery: focus-return sync + paste event used
  // to both deliver the same text (doubled Notepad test windows).
  const now = Date.now();
  if (text === clipLastPasteText && now - clipLastPasteAt < 2500) return;
  clipLastPasteAt = now; clipLastPasteText = text;
  clipLastSent = text;
  clipPostBrowser(text).then(() => {
    if (!rfb) return;
    if (clipGuestAlive) {
      // Guest agent sets the guest clipboard; give it a beat, paste.
      setTimeout(() => {
        if (!rfb) return;
        rfb.sendKey(0xffe3, "ControlLeft", true);
        rfb.sendKey(0x76, "KeyV", true);
        rfb.sendKey(0x76, "KeyV", false);
        rfb.sendKey(0xffe3, "ControlLeft", false);
      }, 1800);
    } else {
      clipTypeIntoGuest(text);
    }
  });
  toast("📋 Pasted into Windows VM");
});
$("btn-clipboard").addEventListener("click", async () => {
  clipSync = !clipSync;
  localStorage.setItem("vmClipboardSync", clipSync ? "1" : "0");
  clipRender();
  if (clipSync) {
    toast("📋 Clipboard shared — copy here, paste in the VM (and back)", 4200);
    // This tap is the user gesture browsers want for clipboard read.
    await clipReadLocal();
    if (clipPendingGuest) clipWriteLocal(clipPendingGuest);
  } else toast("📋 Clipboard sharing off");
});
clipRender();

// --- VM sound (Andrew Dec 30, 2026) -----------------------------------
// VNC carries no audio. Guest sound renders into FREEHPGAMER's
// Headphones endpoint (jack leads nowhere); a PC agent loopback-
// captures it and this page plays it via WebAudio. Aero-only:
// Windows App/RDP audio redirection is a separate endpoint and is
// never touched. Off by default (browsers require a tap for audio
// anyway); the Sound tile toggles, the slider is volume/mute.
let audioCtx = null, audioGain = null, audioWs = null;
let audioOn = false, audioWant = false, audioNextTime = 0;
let audioRate = 48000, audioChannels = 2, audioLeftover = null;
const audioVolumeEl = $("audio-volume");
audioVolumeEl.value = localStorage.getItem("vmAudioVolume") || "80";

function audioApplyVolume() {
  const v = Number(audioVolumeEl.value) / 100;
  audioVolumeEl.style.setProperty("--fill", (v * 100) + "%");
  localStorage.setItem("vmAudioVolume", audioVolumeEl.value);
  if (audioGain) audioGain.gain.value = v * v; // perceptual curve
  $("audio-sym").textContent = !audioOn ? "🔇" : v === 0 ? "🔈" : v < 0.5 ? "🔉" : "🔊";
}
function audioRender() {
  $("btn-audio").setAttribute("aria-pressed", audioOn ? "true" : "false");
  audioApplyVolume();
}
function audioStop(remember = false) {
  if (!remember) audioRetries = 0;
  audioWant = remember;
  audioOn = false;
  if (audioWs) { try { audioWs.close(); } catch (e) {} audioWs = null; }
  audioNextTime = 0; audioLeftover = null;
  audioRender();
}
async function audioStart() {
  if (audioOn) return;
  audioWant = true;
  try {
    if (!audioCtx) {
      audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      audioGain = audioCtx.createGain();
      audioGain.connect(audioCtx.destination);
    }
    await audioCtx.resume();
  } catch (e) {
    toast("⚠ Browser blocked VM sound — tap Sound again", 6000);
    audioWant = false; return;
  }
  audioApplyVolume();
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const ws = new WebSocket(proto + "//" + location.host + "/api/audio");
  ws.binaryType = "arraybuffer";
  audioWs = ws;
  ws.onmessage = (ev) => {
    if (typeof ev.data === "string") {
      try {
        const meta = JSON.parse(ev.data);
        audioRate = meta.sampleRate || 48000;
        audioChannels = meta.channels || 2;
        audioOn = true; audioRetries = 0; audioRender();
        toast("🔊 VM sound on (" + (meta.device || "headphones") + ")");
      } catch (e) { /* header only */ }
      return;
    }
    if (!audioCtx) return;
    let bytes = new Uint8Array(ev.data);
    if (audioLeftover) {
      const merged = new Uint8Array(audioLeftover.length + bytes.length);
      merged.set(audioLeftover); merged.set(bytes, audioLeftover.length);
      bytes = merged; audioLeftover = null;
    }
    const frameBytes = 2 * audioChannels;
    const usable = bytes.length - (bytes.length % frameBytes);
    if (usable < bytes.length) audioLeftover = bytes.slice(usable);
    if (!usable) return;
    const frames = usable / frameBytes;
    const buffer = audioCtx.createBuffer(audioChannels, frames, audioRate);
    const view = new DataView(bytes.buffer, bytes.byteOffset, usable);
    for (let ch = 0; ch < audioChannels; ch++) {
      const out = buffer.getChannelData(ch);
      for (let i = 0; i < frames; i++) {
        out[i] = view.getInt16((i * audioChannels + ch) * 2, true) / 32768;
      }
    }
    const src = audioCtx.createBufferSource();
    src.buffer = buffer; src.connect(audioGain);
    const now = audioCtx.currentTime;
    // ~120 ms jitter buffer; if we drift >350 ms behind (tab was
    // throttled), resync instead of playing stale sound.
    if (audioNextTime < now + 0.03 || audioNextTime > now + 0.35) {
      audioNextTime = now + 0.12;
    }
    src.start(audioNextTime);
    audioNextTime += buffer.duration;
  };
  ws.onclose = () => {
    if (audioWs === ws) {
      const wasOn = audioOn;
      audioWs = null; audioOn = false; audioRender();
      if (wasOn && audioWant && live) {
        // Window still open: heal silently (Jan 1 2027: sound
        // dropped while Andrew typed elsewhere, window open).
        if (audioRetries < 6) {
          audioRetries++;
          setTimeout(() => { if (audioWant && live && !audioWs) audioStart(); },
                     Math.min(8000, 700 * audioRetries));
        } else {
          toast("⚠ VM sound dropped — tap Sound to retry", 6000);
          audioWant = false; audioRetries = 0;
        }
      }
    }
  };
  ws.onerror = () => {
    if (audioWs === ws && !audioOn) {
      toast("⚠ VM sound unavailable — audio agent on FREEHPGAMER not answering", 7000);
      audioWant = false;
    }
  };
}
$("btn-audio").addEventListener("click", () => {
  if (audioOn || audioWs) { audioStop(false); toast("🔇 VM sound off"); }
  else audioStart();
});
audioVolumeEl.addEventListener("input", audioApplyVolume);
audioRender();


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
let lastReturnRefresh = 0;
function refreshOnReturn() {
  if (document.hidden) return;
  // Incremental only, debounced (Jan 1 2027 flash): a full
  // non-incremental update repainted the entire desktop white-ish
  // on every focus return; the server streams changes anyway.
  if (rfb && sessionState === "connected" &&
      Date.now() - lastReturnRefresh > 1500) {
    lastReturnRefresh = Date.now();
    rfb.requestFramebufferUpdate(true);
  }
  if (audioWant && audioCtx && audioCtx.state === "suspended") {
    audioCtx.resume().catch(() => {});
  }
  if (audioWant && live && !audioWs) audioStart();
  clipOnReturn();
}
window.addEventListener("focus", () => { refreshOnReturn(); pollStatus(); });
document.addEventListener("visibilitychange", refreshOnReturn);

// --- Input modes: Touch vs Trackpad + pinch zoom (Andrew Dec 31, 2026) ---
// Touch = finger is the mouse (noVNC gestures, drag windows directly).
// Trackpad = Chrome Remote Desktop style: finger pans a visible cursor,
// tap clicks at the cursor, two-finger tap right-clicks, two-finger
// slide scrolls, pinch zooms and the display pans under the cursor so
// it never leaves the screen. Mode persists; trackpad is the phone
// default because the cursor stays visible while panning.
const coarsePointer = window.matchMedia("(pointer: coarse)").matches;
let inputMode = localStorage.getItem("vmInputMode") ||
  (coarsePointer ? "trackpad" : "touch");
const view = { zoom: 1, panX: 0, panY: 0 }; // stage-px pan, canvas transform
const cursor = { x: 512, y: 384 };          // guest coords
let cursorKnown = false;

function fbSize() {
  const cv = document.querySelector("#screen canvas");
  return cv && cv.width ? { w: cv.width, h: cv.height } : { w: 1024, h: 768 };
}
function stageSize() {
  const el = $("screen-wrap");
  return { w: el.clientWidth || 1, h: el.clientHeight || 1 };
}
// Canvas CSS box (unzoomed): autoscale fit, centered in the stage.
function canvasBox() {
  const fb = fbSize(), st = stageSize();
  const scale = Math.min(st.w / fb.w, st.h / fb.h);
  const w = fb.w * scale, h = fb.h * scale;
  return { x: (st.w - w) / 2, y: (st.h - h) / 2, w, h, scale };
}
function applyView() {
  const cv = document.querySelector("#screen canvas");
  if (cv) {
    cv.style.transform =
      "translate(" + view.panX + "px," + view.panY + "px) scale(" +
      view.zoom + ")";
  }
  placeCursorRing();
}
function clampPan() {
  const st = stageSize(), box = canvasBox();
  const maxX = Math.max(0, (box.w * view.zoom - st.w) / 2 + 24);
  const maxY = Math.max(0, (box.h * view.zoom - st.h) / 2 + 24);
  view.panX = Math.min(maxX, Math.max(-maxX, view.panX));
  view.panY = Math.min(maxY, Math.max(-maxY, view.panY));
  if (view.zoom <= 1.01) { view.zoom = 1; view.panX = 0; view.panY = 0; }
}
// Guest point -> stage px (with zoom/pan applied).
function guestToStage(gx, gy) {
  const box = canvasBox(), st = stageSize();
  const cx = box.x + gx * box.scale, cy = box.y + gy * box.scale;
  return {
    x: st.w / 2 + (cx - st.w / 2) * view.zoom + view.panX,
    y: st.h / 2 + (cy - st.h / 2) * view.zoom + view.panY,
  };
}
function placeCursorRing() {
  const ring = $("cursor-ring");
  const show = inputMode === "trackpad" && live &&
    sessionState === "connected" && cursorKnown;
  ring.classList.toggle("hidden", !show);
  if (!show) return;
  const p = guestToStage(cursor.x, cursor.y);
  ring.style.left = p.x + "px";
  ring.style.top = p.y + "px";
}
// Keep the cursor on screen: pan the display under it (CRD behavior).
function panToCursor() {
  if (view.zoom <= 1.01) return;
  const st = stageSize(), margin = 36;
  let p = guestToStage(cursor.x, cursor.y);
  if (p.x < margin) view.panX += margin - p.x;
  if (p.x > st.w - margin) view.panX -= p.x - (st.w - margin);
  p = guestToStage(cursor.x, cursor.y);
  if (p.y < margin) view.panY += margin - p.y;
  if (p.y > st.h - margin) view.panY -= p.y - (st.h - margin);
  clampPan();
}
function sendMouse(mask) {
  if (!rfb || sessionState !== "connected") return;
  const fb = fbSize();
  cursor.x = Math.min(fb.w - 1, Math.max(0, cursor.x));
  cursor.y = Math.min(fb.h - 1, Math.max(0, cursor.y));
  cursorKnown = true;
  // _sendMouse takes canvas CSS coords and divides by display scale;
  // canvas CSS coord = guest * scale (viewport is the full desktop).
  const box = canvasBox();
  rfb._sendMouse(cursor.x * box.scale, cursor.y * box.scale, mask);
  placeCursorRing();
}
function clickAt(mask) {
  sendMouse(mask);
  setTimeout(() => sendMouse(0), 45);
}
function setInputMode(mode, announce = true) {
  inputMode = mode;
  localStorage.setItem("vmInputMode", mode);
  document.body.classList.toggle("trackpad", mode === "trackpad");
  $("input-mode-sym").textContent = mode === "trackpad" ? "🖱" : "👆";
  $("input-mode-lbl").textContent = mode === "trackpad" ? "Pad" : "Touch";
  $("btn-input-mode").setAttribute("aria-pressed",
    mode === "trackpad" ? "true" : "false");
  if (mode === "touch") { view.zoom = 1; view.panX = 0; view.panY = 0; }
  applyView();
  if (announce) {
    toast(mode === "trackpad"
      ? "Trackpad: pan the cursor, tap to click, two-finger tap = right-click, pinch zooms"
      : "Touch: finger is the mouse — tap and drag windows directly", 4200);
  }
}
$("btn-input-mode").addEventListener("click", () =>
  setInputMode(inputMode === "trackpad" ? "touch" : "trackpad"));

// Screen-space finger delta -> stage-space delta. In portrait the
// stage is CSS-rotated 90deg, so stage +x points down the phone
// screen and stage +y points left; landscape is identity.
function fingerToStage(dx, dy) {
  const portrait = window.matchMedia("(orientation: portrait)").matches;
  return portrait ? { x: dy, y: -dx } : { x: dx, y: dy };
}

const gestureLayer = $("gesture-layer");
const pointers = new Map();
let gesture = null;
gestureLayer.addEventListener("pointerdown", (e) => {
  if (e.pointerType === "mouse") return; // desktop mouse: noVNC direct
  gestureLayer.setPointerCapture(e.pointerId);
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  const now = Date.now();
  if (pointers.size === 1) {
    const doubleTap = gesture && gesture.lastTapAt &&
      now - gesture.lastTapAt < 320;
    gesture = { kind: "one", startX: e.clientX, startY: e.clientY,
      lastX: e.clientX, lastY: e.clientY, startAt: now, moved: 0,
      dragging: false, doubleTap, lastTapAt: gesture ? gesture.lastTapAt : 0,
      longTimer: setTimeout(() => {
        if (gesture && gesture.kind === "one" && gesture.moved < 8 &&
            !gesture.dragging) {
          gesture.longPressed = true;
          clickAt(4); // long press = right-click
          if (navigator.vibrate) navigator.vibrate(12);
        }
      }, 520) };
    if (doubleTap) {
      // Second tap held = drag: button goes down now, moves drag,
      // release drops. A quick second tap is a double-click (below).
      gesture.dragTimer = setTimeout(() => {
        if (gesture && gesture.kind === "one" && pointers.size === 1) {
          gesture.dragging = true;
          sendMouse(1);
        }
      }, 180);
    }
  } else if (pointers.size === 2) {
    if (gesture) { clearTimeout(gesture.longTimer); clearTimeout(gesture.dragTimer); }
    if (gesture && gesture.dragging) sendMouse(0);
    const pts = [...pointers.values()];
    gesture = { kind: "two", startAt: now, moved: 0,
      startDist: Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y),
      startZoom: view.zoom,
      midX: (pts[0].x + pts[1].x) / 2, midY: (pts[0].y + pts[1].y) / 2,
      scrollAcc: 0, pinched: false,
      lastTapAt: gesture ? gesture.lastTapAt : 0 };
  }
  e.preventDefault();
});
gestureLayer.addEventListener("pointermove", (e) => {
  if (!pointers.has(e.pointerId) || !gesture) return;
  const prev = pointers.get(e.pointerId);
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (gesture.kind === "one" && pointers.size === 1) {
    const dx = e.clientX - gesture.lastX, dy = e.clientY - gesture.lastY;
    gesture.lastX = e.clientX; gesture.lastY = e.clientY;
    gesture.moved += Math.abs(dx) + Math.abs(dy);
    if (gesture.moved > 8) clearTimeout(gesture.longTimer);
    if (gesture.dragging || gesture.moved > 3) {
      const sd = fingerToStage(dx, dy);
      const box = canvasBox();
      // Slight acceleration like CRD; divided by zoom so the cursor
      // tracks the finger on screen at any zoom level.
      const gain = 1.35 / (box.scale * view.zoom);
      cursor.x += sd.x * gain;
      cursor.y += sd.y * gain;
      panToCursor();
      sendMouse(gesture.dragging ? 1 : 0);
      applyView();
    }
  } else if (gesture.kind === "two" && pointers.size === 2) {
    const pts = [...pointers.values()];
    const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
    const midX = (pts[0].x + pts[1].x) / 2, midY = (pts[0].y + pts[1].y) / 2;
    const dMidX = midX - gesture.midX, dMidY = midY - gesture.midY;
    gesture.midX = midX; gesture.midY = midY;
    gesture.moved += Math.abs(dMidX) + Math.abs(dMidY);
    const ratio = dist / Math.max(1, gesture.startDist);
    if (Math.abs(ratio - 1) > 0.06 || gesture.pinched) {
      gesture.pinched = true;
      view.zoom = Math.min(3.5, Math.max(1, gesture.startZoom * ratio));
      const sd = fingerToStage(dMidX, dMidY);
      view.panX += sd.x; view.panY += sd.y;
      clampPan();
      applyView();
    } else {
      // Two-finger slide = scroll wheel at the cursor.
      const sd = fingerToStage(dMidX, dMidY);
      gesture.scrollAcc += sd.y;
      while (gesture.scrollAcc > 26) {
        gesture.scrollAcc -= 26; clickAt(16); // wheel down
      }
      while (gesture.scrollAcc < -26) {
        gesture.scrollAcc += 26; clickAt(8); // wheel up
      }
    }
  }
  e.preventDefault();
});
function endPointer(e) {
  if (!pointers.has(e.pointerId)) return;
  pointers.delete(e.pointerId);
  if (!gesture) return;
  const now = Date.now();
  if (gesture.kind === "one" && pointers.size === 0) {
    clearTimeout(gesture.longTimer);
    clearTimeout(gesture.dragTimer);
    if (gesture.dragging) {
      sendMouse(0);
      gesture.lastTapAt = 0;
    } else if (!gesture.longPressed && gesture.moved < 10 &&
               now - gesture.startAt < 350) {
      if (gesture.doubleTap) {
        clickAt(1);
        setTimeout(() => clickAt(1), 90); // double-click
        gesture.lastTapAt = 0;
      } else {
        clickAt(1);
        gesture.lastTapAt = now;
      }
    } else {
      gesture.lastTapAt = 0;
    }
    const keep = gesture.lastTapAt;
    gesture = keep ? { lastTapAt: keep } : null;
  } else if (gesture.kind === "two" && pointers.size < 2) {
    if (!gesture.pinched && gesture.moved < 12 &&
        now - gesture.startAt < 350) {
      clickAt(4); // two-finger tap = right-click
    }
    if (pointers.size === 0) gesture = null;
    else gesture = { kind: "dead", lastTapAt: 0 }; // lift last finger cleanly
  } else if (pointers.size === 0) {
    gesture = null;
  }
}
gestureLayer.addEventListener("pointerup", endPointer);
gestureLayer.addEventListener("pointercancel", endPointer);
gestureLayer.addEventListener("contextmenu", (e) => e.preventDefault());

// Touch mode still gets pinch zoom: intercept only two-finger touch
// on the screen, single finger falls through to noVNC untouched.
let touchPinch = null;
$("screen-wrap").addEventListener("touchstart", (e) => {
  if (inputMode !== "touch" || e.touches.length !== 2) return;
  const [a, b] = e.touches;
  touchPinch = { dist: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY),
    zoom: view.zoom };
}, { passive: true });
$("screen-wrap").addEventListener("touchmove", (e) => {
  if (inputMode !== "touch" || !touchPinch || e.touches.length !== 2) return;
  const [a, b] = e.touches;
  const dist = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
  view.zoom = Math.min(3.5, Math.max(1, touchPinch.zoom * dist / touchPinch.dist));
  clampPan();
  applyView();
}, { passive: true });
$("screen-wrap").addEventListener("touchend", () => { touchPinch = null; });

// --- Viewer heartbeat + guest keep-awake (Andrew Dec 31, 2026) ---
// The guest screen turned off after 1-2 min away even though the
// session was open: Windows' own display-sleep timer, which no
// viewer input was resetting. While connected, F15 (a key nothing
// uses) every 40s resets the guest idle timer; the heartbeat tells
// the server a viewer is truly here so idle-unload only counts
// true disconnect / no viewer.
setInterval(() => {
  if (!live) return;
  fetch("/api/heartbeat", { method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ vm: currentVm }) }).catch(() => {});
  if (rfb && sessionState === "connected" && !document.hidden) rfb.sendKey(0xffcc, "F15");
}, 15000);

// --- Edge-to-edge fullscreen (Andrew Dec 31, 2026) ---
// iPhone Safari has no element fullscreen, so Aero's nav bar kept
// eating screen. Full now also asks Aero (parent) to float its
// Recents/Home as a translucent overlay and give the app every
// pixel; the VM rail floats over the desktop the same way.
let edgeMode = false;
function setEdgeMode(on) {
  edgeMode = on;
  document.body.classList.toggle("edge", on);
  try {
    if (window.parent !== window) {
      window.parent.postMessage({ type: "aero-edge", on }, "*");
    }
  } catch (e) { /* standalone page: rail overlay still applies */ }
  rescaleSoon();
}
window.addEventListener("message", (e) => {
  if (e.data && e.data.type === "aero-edge-exit" && edgeMode) {
    setEdgeMode(false);
    toast("Edge-to-edge off — nav bar back");
  }
});
setInputMode(inputMode, false);
