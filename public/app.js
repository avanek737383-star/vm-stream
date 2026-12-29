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
  $("toolbar").classList.toggle("hidden", !connected);
  $("screen-wrap").classList.toggle("hidden", !connected && !busyAction);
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

async function connect() {
  if (rfb) return;
  overlay("Connecting to " + VMS[currentVm].label + "…");
  $("screen-wrap").classList.remove("hidden");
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
    overlay(null);
    toast("Connected — touch is the mouse, rotate for landscape");
    render();
  });
  rfb.addEventListener("disconnect", (e) => {
    const clean = e.detail && e.detail.clean;
    rfb = null;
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
$("btn-keyboard").addEventListener("click", () => {
  kbd.value = ""; kbdValue = "";
  kbd.focus();
  toast("Keyboard up — typing goes to the VM");
});
$("btn-fullscreen").addEventListener("click", async () => {
  const wrap = $("screen-wrap");
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await wrap.requestFullscreen();
  } catch (e) {
    toast("Fullscreen not available here — rotate to landscape instead");
  }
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
