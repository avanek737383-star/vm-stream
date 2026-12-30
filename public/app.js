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
  detail.textContent = status && status.error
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
  $("btn-connect").disabled = !!busyAction || connected || !(s && s.vncListening);
  $("btn-connect").textContent = connected
    ? "Connected to " + VMS[currentVm].label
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
  try {
    const res = await fetch("/api/status", { cache: "no-store" });
    status = await res.json();
  } catch (e) {
    status = { vms: {}, error: "Status check failed: " + e.message };
  }
  render();
}

async function control(action) {
  const label = { start: "Starting", stop: "Shutting down",
                  suspend: "Suspending", hardstop: "Force stopping" }[action];
  if (action === "stop" &&
      !confirm("Shut down " + VMS[currentVm].name + " cleanly?")) return;
  busyAction = label + " " + VMS[currentVm].label;
  render();
  toast(busyAction + "… this can take a minute", 6000);
  try {
    const res = await fetch("/api/control", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ vm: currentVm, action }),
    });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || data.output || "control failed");
    toast(VMS[currentVm].label + ": " + action + " done");
    if (action !== "start") disconnect(false);
  } catch (e) {
    toast("⚠ " + e.message, 5000);
  } finally {
    busyAction = null;
    await pollStatus();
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
  if (rfb || live) return;
  live = true;
  sessionState = "connecting";
  tryLockLandscape();
  overlay("Connecting to " + VMS[currentVm].label + "…");
  render(); // screen fills the stage immediately, before the socket
  let password = "";
  try {
    const res = await fetch("/api/session", { cache: "no-store" });
    password = (await res.json()).password || "";
  } catch (e) { /* RFB will prompt-fail visibly if password is required */ }
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const url = proto + "//" + location.host + "/websockify?vm=" + currentVm;
  rfb = new RFB($("screen"), url, { credentials: { password } });
  rfb.scaleViewport = true;
  rfb.resizeSession = false;
  rfb.clipViewport = false;
  rfb.background = "#000";
  rfb.addEventListener("connect", () => {
    sessionState = "connected";
    overlay(null);
    tryLockLandscape();
    toast("Connected — desktop stays landscape, controls on the right");
    render();
  });
  rfb.addEventListener("disconnect", (e) => {
    const clean = e.detail && e.detail.clean;
    rfb = null;
    live = false;
    sessionState = "off";
    unlockOrientation();
    overlay(null);
    if (!clean) toast("⚠ Connection dropped — tap Connect to retry", 4500);
    render();
    pollStatus();
  });
  rfb.addEventListener("securityfailure", (e) => {
    toast("⚠ VNC security failure: " + (e.detail.reason || e.detail.status), 5000);
  });
  render();
}

function disconnect(notify = true) {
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
pollStatus().then(() => {
  // Launcher entries pass autoconnect=1: if the VM is already up, go
  // straight to its screen; if not, the Start button is right there.
  const s = vmStatus();
  if (new URLSearchParams(location.search).get("autoconnect") === "1" &&
      s && s.vncListening) {
    connect();
  }
});
setInterval(pollStatus, 8000);
