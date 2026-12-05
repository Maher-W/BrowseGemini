// background.js - BrowseGemini Chrome Extension Service Worker (MV3)

// State
let ws = null;
let currentStatus = "off"; // "off" | "connecting" | "connected" | "error" | "blocked"
let lastErrorMessage = "";
let reconnectTimer = null;
let reconnectAttempts = 0;
let hadHandshakeError = false;
const attachedTabs = new Map(); // tabId -> boolean
const consoleLogs = new Map(); // tabId -> Array<{level, text, timestamp}>
const networkLogs = new Map(); // tabId -> Map<requestId, entry>
const networkEnabledTabs = new Set(); // tabId
const MAX_LOGS_PER_TAB = 150;

let cachedConfig = {
  enabled: false,
  deviceAllowed: false,
  serverUrl: "",
  token: ""
};

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== "local") return;
  if (changes.enabled) cachedConfig.enabled = Boolean(changes.enabled.newValue);
  if (changes.deviceAllowed) cachedConfig.deviceAllowed = Boolean(changes.deviceAllowed.newValue);
  if (changes.serverUrl) cachedConfig.serverUrl = changes.serverUrl.newValue || "";
  if (changes.token) cachedConfig.token = changes.token.newValue || "";
});

// Initialize on service worker startup
chrome.runtime.onStartup.addListener(() => {
  initFromStorage();
});

chrome.runtime.onInstalled.addListener(() => {
  initFromStorage();
});

// Build WebSocket URL from a plain domain (or domain:port)
// background.js is the only place that constructs the full wss:// URL
function buildWebSocketUrl(domain) {
  let d = (domain || "").trim();
  if (!d) return "";
  // Strip any protocols or paths the user may have pasted
  d = d.replace(/^(https?|wss?):\/\//i, "");
  d = d.split("/")[0]; // keep only host:port
  const isLocal = d.startsWith("localhost") || d.startsWith("127.0.0.1");
  const protocol = isLocal ? "ws://" : "wss://";
  return protocol + d + "/ws";
}

async function initFromStorage() {
  const config = await chrome.storage.local.get({
    enabled: false,
    deviceAllowed: false,
    serverUrl: "",
    token: ""
  });
  cachedConfig = { ...config };

  if (config.enabled && config.deviceAllowed && config.serverUrl) {
    connectWebSocket(config.serverUrl, config.token);
    startKeepAlive();
  } else {
    currentStatus = config.enabled && !config.deviceAllowed ? "blocked" : "off";
    stopKeepAlive();
    detachAllDebuggers();
  }
}

// Keep-alive using chrome.alarms (MV3 wakes up when alarm fires)
function startKeepAlive() {
  chrome.alarms.create("geminiKeepAlive", { periodInMinutes: 0.33 }); // ~20 seconds
}

function stopKeepAlive() {
  chrome.alarms.clear("geminiKeepAlive");
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "geminiKeepAlive") {
    if (ws && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify({ type: "ping", timestamp: Date.now() }));
      } catch (e) {
        console.warn("Error sending ping frame:", e);
      }
    }
  }
});

// Clean up debugger sessions if tab is closed or detached
chrome.tabs.onRemoved.addListener((tabId) => {
  attachedTabs.delete(tabId);
  consoleLogs.delete(tabId);
  networkLogs.delete(tabId);
  networkEnabledTabs.delete(tabId);
});

chrome.debugger.onDetach.addListener((source, reason) => {
  if (source.tabId) {
    attachedTabs.delete(source.tabId);
    networkEnabledTabs.delete(source.tabId);
    console.log(`Debugger detached from tab ${source.tabId}: ${reason}`);
  }
});

// Buffer console & network events from attached tabs
chrome.debugger.onEvent.addListener((source, method, params) => {
  const tabId = source.tabId;
  if (!tabId) return;

  if (method === "Runtime.consoleAPICalled") {
    const list = consoleLogs.get(tabId) || [];
    const text = (params.args || [])
      .map((a) => (a.value !== undefined ? String(a.value) : a.description || a.type || ""))
      .join(" ");
    list.push({
      level: params.type || "log",
      text: text.slice(0, 1000),
      timestamp: params.timestamp || Date.now()
    });
    if (list.length > MAX_LOGS_PER_TAB) list.shift();
    consoleLogs.set(tabId, list);
  } else if (method === "Runtime.exceptionThrown") {
    const list = consoleLogs.get(tabId) || [];
    const details = params.exceptionDetails || {};
    const msg = details.exception?.description || details.text || "Uncaught exception";
    list.push({
      level: "error",
      text: msg.slice(0, 1000),
      timestamp: params.timestamp || Date.now()
    });
    if (list.length > MAX_LOGS_PER_TAB) list.shift();
    consoleLogs.set(tabId, list);
  } else if (method === "Network.requestWillBeSent") {
    const map = networkLogs.get(tabId) || new Map();
    if (map.size >= MAX_LOGS_PER_TAB) {
      const oldestKey = map.keys().next().value;
      if (oldestKey !== undefined) map.delete(oldestKey);
    }
    map.set(params.requestId, {
      requestId: params.requestId,
      url: params.request?.url || "",
      method: params.request?.method || "GET",
      type: params.type || "Other",
      status: null,
      statusText: "",
      failed: false,
      errorText: "",
      timestamp: Date.now()
    });
    networkLogs.set(tabId, map);
  } else if (method === "Network.responseReceived") {
    const map = networkLogs.get(tabId);
    const entry = map?.get(params.requestId);
    if (entry && params.response) {
      entry.status = params.response.status;
      entry.statusText = params.response.statusText || "";
      if (params.type) entry.type = params.type;
    }
  } else if (method === "Network.loadingFailed") {
    const map = networkLogs.get(tabId);
    const entry = map?.get(params.requestId);
    if (entry) {
      entry.failed = true;
      entry.errorText = params.errorText || "Failed";
    }
  }
});

// Detach all debuggers immediately
async function detachAllDebuggers() {
  const tabsToDetach = Array.from(attachedTabs.keys());
  attachedTabs.clear();
  networkEnabledTabs.clear();
  for (const tabId of tabsToDetach) {
    try {
      await chrome.debugger.detach({ tabId });
    } catch (e) {
      // Tab might already be closed or detached
    }
  }
}

// Ensure CDP debugger is attached to target tab (parallel domain enable)
async function ensureDebuggerAttached(tabId) {
  if (attachedTabs.get(tabId)) {
    return true;
  }

  try {
    await chrome.debugger.attach({ tabId }, "1.3");
    await Promise.all([
      chrome.debugger.sendCommand({ tabId }, "Page.enable"),
      chrome.debugger.sendCommand({ tabId }, "Runtime.enable"),
      chrome.debugger.sendCommand({ tabId }, "DOM.enable")
    ]);
    attachedTabs.set(tabId, true);
    return true;
  } catch (err) {
    console.error(`Failed to attach debugger to tab ${tabId}:`, err);
    throw new Error(`Could not attach debugger to tab ${tabId}: ${err.message}`);
  }
}

// Helper to resolve the target tab
async function resolveTargetTab(tabId) {
  if (tabId && typeof tabId === "number") {
    try {
      const tab = await chrome.tabs.get(tabId);
      if (tab) return tab;
    } catch (e) {
      // Fall through to active tab
    }
  }

  // Find active tab in current or last focused window
  const activeTabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (activeTabs.length > 0) {
    return activeTabs[0];
  }

  // Fallback to any active tab
  const anyActive = await chrome.tabs.query({ active: true });
  if (anyActive.length > 0) {
    return anyActive[0];
  }

  throw new Error("No active browser tab found.");
}

// WebSocket Connection Manager
async function connectWebSocket(serverUrl, token) {
  const { enabled, deviceAllowed } = await chrome.storage.local.get({
    enabled: false,
    deviceAllowed: false
  });

  if (!enabled) {
    currentStatus = "off";
    lastErrorMessage = "";
    if (ws) {
      try { ws.close(); } catch (e) {}
      ws = null;
    }
    detachAllDebuggers();
    return;
  }

  if (!deviceAllowed) {
    currentStatus = "blocked";
    lastErrorMessage = "Device not authorized. Check 'Allow Gemini' in settings.";
    if (ws) {
      try { ws.close(); } catch (e) {}
      ws = null;
    }
    detachAllDebuggers();
    return;
  }

  if (ws) {
    try {
      ws.onclose = null;
      ws.onerror = null;
      ws.close();
    } catch (e) {}
    ws = null;
  }

  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  currentStatus = "connecting";
  lastErrorMessage = "";
  hadHandshakeError = false;

  const wsUrl = buildWebSocketUrl(serverUrl);
  let finalUrl = wsUrl;
  try {
    const parsed = new URL(wsUrl);
    if (token) {
      parsed.searchParams.set("token", token);
    }
    finalUrl = parsed.toString();
  } catch (e) {
    currentStatus = "error";
    lastErrorMessage = "Invalid server URL format";
    return;
  }

  try {
    ws = new WebSocket(finalUrl);
  } catch (e) {
    currentStatus = "error";
    lastErrorMessage = e.message || "Failed to create WebSocket connection";
    scheduleReconnect();
    return;
  }

  ws.onopen = () => {
    console.log("WebSocket connected to MCP server:", wsUrl);
    currentStatus = "connected";
    lastErrorMessage = "";
    reconnectAttempts = 0;
    hadHandshakeError = false;

    // Send hello handshake
    ws.send(JSON.stringify({
      type: "handshake",
      role: "chrome-extension",
      version: "1.0.0",
      timestamp: Date.now()
    }));
  };

  ws.onmessage = async (event) => {
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch (e) {
      console.error("Invalid JSON message from server:", event.data);
      return;
    }

    if (msg.type === "ping") {
      ws.send(JSON.stringify({ type: "pong", timestamp: Date.now() }));
      return;
    }

    if (msg.type === "pong") {
      return;
    }

    if (msg.id && msg.action) {
      handleToolRequest(msg);
    }
  };

  ws.onerror = (err) => {
    console.warn("WebSocket error:", err);
    hadHandshakeError = true;
    currentStatus = "error";
    lastErrorMessage = "Connection rejected. Verify server URL and password.";
  };

  ws.onclose = (event) => {
    console.log(`WebSocket closed: code=${event.code}, reason=${event.reason}`);
    ws = null;
    chrome.storage.local.get({ enabled: false, deviceAllowed: false }, (cfg) => {
      if (!cfg.enabled) {
        currentStatus = "off";
        lastErrorMessage = "";
        detachAllDebuggers();
        return;
      }
      if (!cfg.deviceAllowed) {
        currentStatus = "blocked";
        lastErrorMessage = "Device access not allowed.";
        detachAllDebuggers();
        return;
      }

      if (hadHandshakeError) {
        currentStatus = "error";
      } else {
        currentStatus = "connecting";
      }
      scheduleReconnect();
    });
  };
}

function scheduleReconnect() {
  chrome.storage.local.get({ enabled: false, deviceAllowed: false, serverUrl: "", token: "" }, (cfg) => {
    if (!cfg.enabled || !cfg.deviceAllowed) {
      return;
    }

    reconnectAttempts++;
    const delay = Math.min(1500 * Math.pow(1.5, reconnectAttempts - 1), 30000);
    console.log(`Scheduling reconnect attempt ${reconnectAttempts} in ${Math.round(delay)}ms...`);

    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connectWebSocket(cfg.serverUrl, cfg.token);
    }, delay);
  });
}

// Tool Request Router & Execution
async function handleToolRequest(request) {
  const { id, action, params = {} } = request;

  try {
    if (!cachedConfig.serverUrl) {
      const stored = await chrome.storage.local.get({
        enabled: false,
        deviceAllowed: false,
        serverUrl: "",
        token: ""
      });
      cachedConfig = { ...stored };
    }

    if (!cachedConfig.enabled) {
      throw new Error("BrowseGemini is currently toggled OFF in Chrome.");
    }

    if (!cachedConfig.deviceAllowed) {
      throw new Error("Gemini is not authorized to connect to this device. Please allow access in the BrowseGemini extension.");
    }

    let result;
    switch (action) {
      case "browser_tabs":
        result = await handleBrowserTabs(params);
        break;
      case "browser_screenshot":
        result = await handleBrowserScreenshot(params);
        break;
      case "browser_get_elements":
        result = await handleBrowserGetElements(params);
        break;
      case "browser_read_page":
        result = await handleBrowserReadPage(params);
        break;
      case "browser_find":
        result = await handleBrowserFind(params);
        break;
      case "browser_click":
        result = await handleBrowserClick(params);
        break;
      case "browser_move_mouse":
        result = await handleBrowserMoveMouse(params);
        break;
      case "browser_drag":
        result = await handleBrowserDrag(params);
        break;
      case "browser_scroll":
        result = await handleBrowserScroll(params);
        break;
      case "browser_type":
        result = await handleBrowserType(params);
        break;
      case "browser_fill":
        result = await handleBrowserFill(params);
        break;
      case "browser_select":
        result = await handleBrowserSelect(params);
        break;
      case "browser_shortcut":
        result = await handleBrowserShortcut(params);
        break;
      case "browser_navigate":
        result = await handleBrowserNavigate(params);
        break;
      case "browser_wait":
        result = await handleBrowserWait(params);
        break;
      case "browser_eval":
        result = await handleBrowserEval(params);
        break;
      case "browser_console_logs":
        result = await handleBrowserConsoleLogs(params);
        break;
      case "browser_network_logs":
        result = await handleBrowserNetworkLogs(params);
        break;
      case "browser_cookies":
        result = await handleBrowserCookies(params);
        break;
      default:
        throw new Error(`Unknown browser action: ${action}`);
    }

    sendResponse(id, { success: true, data: result });
  } catch (err) {
    console.error(`Error executing action ${action}:`, err);
    sendResponse(id, { success: false, error: err.message || String(err) });
  }
}

function sendResponse(id, payload) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ id, ...payload }));
  }
}

// -------------------------------------------------------------
// Tool Implementations
// -------------------------------------------------------------

// 1. browser_tabs: list | new | switch | close
async function handleBrowserTabs(params) {
  const { action = "list", tabId, url } = params;

  if (action === "list") {
    const tabs = await chrome.tabs.query({});
    return tabs.map(t => ({
      id: t.id,
      title: t.title || "",
      url: t.url || "",
      active: !!t.active,
      windowId: t.windowId,
      pinned: !!t.pinned
    }));
  }

  if (action === "new") {
    const newTab = await chrome.tabs.create({
      url: url || "about:blank",
      active: true
    });
    return {
      tabId: newTab.id,
      url: newTab.url || url || "about:blank",
      title: newTab.title || "",
      active: true
    };
  }

  if (action === "switch") {
    if (!tabId) throw new Error("tabId is required for 'switch' action");
    const updated = await chrome.tabs.update(tabId, { active: true });
    if (updated.windowId) {
      await chrome.windows.update(updated.windowId, { focused: true });
    }
    return { tabId: updated.id, title: updated.title, url: updated.url, active: true };
  }

  if (action === "close") {
    if (!tabId) throw new Error("tabId is required for 'close' action");
    if (attachedTabs.has(tabId)) {
      try {
        await chrome.debugger.detach({ tabId });
      } catch (e) {}
      attachedTabs.delete(tabId);
    }
    await chrome.tabs.remove(tabId);
    return { closedTabId: tabId, success: true };
  }

  throw new Error(`Unknown tabs action: ${action}`);
}

// 2. browser_screenshot: captures CDP screenshot, ensures viewport match & max width 1280px
async function handleBrowserScreenshot(params) {
  const targetTab = await resolveTargetTab(params.tabId);
  await ensureDebuggerAttached(targetTab.id);

  const quality = typeof params.quality === "number" ? Math.min(100, Math.max(20, params.quality)) : 75;
  const fullPage = Boolean(params.fullPage);

  const [result, layout] = await Promise.all([
    chrome.debugger.sendCommand(
      { tabId: targetTab.id },
      "Page.captureScreenshot",
      {
        format: "jpeg",
        quality,
        captureBeyondViewport: fullPage,
        fromSurface: true
      }
    ),
    chrome.debugger.sendCommand({ tabId: targetTab.id }, "Page.getLayoutMetrics")
  ]);

  let base64Data = result.data;
  const vp = layout.cssVisualViewport || layout.visualViewport || {};
  let width = vp.clientWidth || 1280;
  let height = vp.clientHeight || 720;

  if (fullPage && layout.contentSize) {
    width = layout.contentSize.width || width;
    height = layout.contentSize.height || height;
  }

  // Only decode/resize when the captured image exceeds maxWidth (1280px)
  const maxWidth = 1280;
  if (!fullPage && width > maxWidth) {
    try {
      const resp = await fetch("data:image/jpeg;base64," + base64Data);
      const blob = await resp.blob();
      const bitmap = await createImageBitmap(blob);

      if (bitmap.width > maxWidth) {
        const scale = maxWidth / bitmap.width;
        const targetW = maxWidth;
        const targetH = Math.round(bitmap.height * scale);

        const canvas = new OffscreenCanvas(targetW, targetH);
        const ctx = canvas.getContext("2d");
        ctx.drawImage(bitmap, 0, 0, targetW, targetH);
        const resizedBlob = await canvas.convertToBlob({ type: "image/jpeg", quality: quality / 100 });
        const buf = await resizedBlob.arrayBuffer();
        const bytes = new Uint8Array(buf);
        let binary = "";
        for (let i = 0; i < bytes.length; i += 8192) {
          binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
        }
        base64Data = btoa(binary);
        width = targetW;
        height = targetH;
      }
      bitmap.close();
    } catch (canvasErr) {
      console.warn("OffscreenCanvas resize skipped or failed:", canvasErr);
    }
  }

  return {
    tabId: targetTab.id,
    url: targetTab.url,
    title: targetTab.title,
    width: Math.round(width),
    height: Math.round(height),
    image: base64Data
  };
}

// 3. browser_get_elements: returns visible interactive elements with center (x, y)
async function handleBrowserGetElements(params) {
  const targetTab = await resolveTargetTab(params.tabId);
  await ensureDebuggerAttached(targetTab.id);

  const evaluationScript = `(() => {
    const selectors = [
      'a[href]', 'button', 'input', 'textarea', 'select',
      '[role="button"]', '[role="link"]', '[role="checkbox"]',
      '[role="menuitem"]', '[role="tab"]', '[role="combobox"]',
      '[onclick]', '[tabindex]:not([tabindex="-1"])'
    ];
    const elements = document.querySelectorAll(selectors.join(', '));
    const results = [];
    let idx = 0;

    for (const el of elements) {
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      if (rect.bottom < 0 || rect.top > window.innerHeight) continue;
      if (rect.right < 0 || rect.left > window.innerWidth) continue;

      const style = window.getComputedStyle(el);
      if (style.visibility === 'hidden' || style.display === 'none' || style.opacity === '0') continue;

      let text = el.innerText || el.textContent || '';
      if (!text.trim()) {
        text = el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('title') || el.value || el.name || '';
      }
      text = text.replace(/\\s+/g, ' ').trim().slice(0, 100);

      const centerX = Math.round(rect.left + rect.width / 2);
      const centerY = Math.round(rect.top + rect.height / 2);

      results.push({
        index: idx++,
        tag: el.tagName.toLowerCase(),
        text: text,
        x: centerX,
        y: centerY,
        width: Math.round(rect.width),
        height: Math.round(rect.height),
        type: el.type || undefined,
        role: el.getAttribute('role') || undefined,
        disabled: el.disabled || el.getAttribute('aria-disabled') === 'true'
      });
      if (results.length >= 150) break;
    }
    return results;
  })()`;

  const evalResult = await chrome.debugger.sendCommand(
    { tabId: targetTab.id },
    "Runtime.evaluate",
    {
      expression: evaluationScript,
      returnByValue: true
    }
  );

  if (evalResult.exceptionDetails) {
    throw new Error(`Script evaluation error: ${evalResult.exceptionDetails.text}`);
  }

  return {
    tabId: targetTab.id,
    url: targetTab.url,
    elements: evalResult.result.value || []
  };
}

// Helper: resolve center (x, y) of a CSS selector (scrolling it into view if needed)
async function resolveSelectorCenter(tabId, selector) {
  const res = await chrome.debugger.sendCommand(
    { tabId },
    "Runtime.evaluate",
    {
      expression: `(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return { found: false };
        el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        const r = el.getBoundingClientRect();
        return {
          found: true,
          x: Math.round(r.left + r.width / 2),
          y: Math.round(r.top + r.height / 2),
          width: Math.round(r.width),
          height: Math.round(r.height)
        };
      })()`,
      returnByValue: true
    }
  );
  if (res.exceptionDetails) {
    throw new Error(`Selector error: ${res.exceptionDetails.text}`);
  }
  const val = res.result?.value;
  if (!val || !val.found) {
    throw new Error(`Element not found for selector: ${selector}`);
  }
  return { x: val.x, y: val.y };
}

// 4. browser_click: trusted Input.dispatchMouseEvent (supports x/y or CSS selector)
async function handleBrowserClick(params) {
  let { x, y, selector, button = "left", clickCount = 1 } = params;
  const targetTab = await resolveTargetTab(params.tabId);
  await ensureDebuggerAttached(targetTab.id);

  if (selector && (x === undefined || y === undefined)) {
    const pt = await resolveSelectorCenter(targetTab.id, selector);
    x = pt.x;
    y = pt.y;
  }

  if (x === undefined || y === undefined) {
    throw new Error("Either (x, y) coordinates or selector are required for browser_click");
  }

  const btn = button.toLowerCase();
  const cCount = clickCount || 1;

  await chrome.debugger.sendCommand({ tabId: targetTab.id }, "Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x,
    y
  });

  await chrome.debugger.sendCommand({ tabId: targetTab.id }, "Input.dispatchMouseEvent", {
    type: "mousePressed",
    x,
    y,
    button: btn,
    clickCount: cCount
  });

  await chrome.debugger.sendCommand({ tabId: targetTab.id }, "Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x,
    y,
    button: btn,
    clickCount: cCount
  });

  if (cCount === 2) {
    await chrome.debugger.sendCommand({ tabId: targetTab.id }, "Input.dispatchMouseEvent", {
      type: "mousePressed",
      x,
      y,
      button: btn,
      clickCount: 2
    });
    await chrome.debugger.sendCommand({ tabId: targetTab.id }, "Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x,
      y,
      button: btn,
      clickCount: 2
    });
  }

  return { clicked: true, x, y, button: btn, clickCount: cCount };
}

// 5. browser_move_mouse
async function handleBrowserMoveMouse(params) {
  const { x, y } = params;
  if (x === undefined || y === undefined) {
    throw new Error("x and y are required for browser_move_mouse");
  }

  const targetTab = await resolveTargetTab(params.tabId);
  await ensureDebuggerAttached(targetTab.id);

  await chrome.debugger.sendCommand({ tabId: targetTab.id }, "Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x,
    y
  });

  return { moved: true, x, y };
}

// 6. browser_drag
async function handleBrowserDrag(params) {
  const { startX, startY, endX, endY } = params;
  if (startX === undefined || startY === undefined || endX === undefined || endY === undefined) {
    throw new Error("startX, startY, endX, endY are required for browser_drag");
  }

  const targetTab = await resolveTargetTab(params.tabId);
  await ensureDebuggerAttached(targetTab.id);

  await chrome.debugger.sendCommand({ tabId: targetTab.id }, "Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x: startX,
    y: startY
  });

  await chrome.debugger.sendCommand({ tabId: targetTab.id }, "Input.dispatchMouseEvent", {
    type: "mousePressed",
    x: startX,
    y: startY,
    button: "left",
    clickCount: 1
  });

  const steps = 8;
  for (let i = 1; i <= steps; i++) {
    const curX = Math.round(startX + ((endX - startX) * i) / steps);
    const curY = Math.round(startY + ((endY - startY) * i) / steps);
    await chrome.debugger.sendCommand({ tabId: targetTab.id }, "Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: curX,
      y: curY,
      button: "left"
    });
  }

  await chrome.debugger.sendCommand({ tabId: targetTab.id }, "Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x: endX,
    y: endY,
    button: "left",
    clickCount: 1
  });

  return { dragged: true, from: { x: startX, y: startY }, to: { x: endX, y: endY } };
}

// 7. browser_scroll
async function handleBrowserScroll(params) {
  const { x = 640, y = 360, deltaX = 0, deltaY = 0 } = params;

  const targetTab = await resolveTargetTab(params.tabId);
  await ensureDebuggerAttached(targetTab.id);

  await chrome.debugger.sendCommand({ tabId: targetTab.id }, "Input.dispatchMouseEvent", {
    type: "mouseWheel",
    x,
    y,
    deltaX,
    deltaY
  });

  return { scrolled: true, x, y, deltaX, deltaY };
}

// 8. browser_type
async function handleBrowserType(params) {
  const { text, pressEnter = false } = params;
  if (text === undefined) {
    throw new Error("text is required for browser_type");
  }

  const targetTab = await resolveTargetTab(params.tabId);
  await ensureDebuggerAttached(targetTab.id);

  await chrome.debugger.sendCommand({ tabId: targetTab.id }, "Input.insertText", {
    text: String(text)
  });

  if (pressEnter) {
    await chrome.debugger.sendCommand({ tabId: targetTab.id }, "Input.dispatchKeyEvent", {
      type: "rawKeyDown",
      windowsVirtualKeyCode: 13,
      key: "Enter",
      code: "Enter"
    });
    await chrome.debugger.sendCommand({ tabId: targetTab.id }, "Input.dispatchKeyEvent", {
      type: "keyUp",
      windowsVirtualKeyCode: 13,
      key: "Enter",
      code: "Enter"
    });
  }

  return { typed: true, textLength: text.length, pressedEnter: pressEnter };
}

// 9. browser_shortcut
async function handleBrowserShortcut(params) {
  const { shortcut } = params;
  if (!shortcut || typeof shortcut !== "string") {
    throw new Error("shortcut string is required (e.g. 'Ctrl+C', 'Ctrl+T', 'Enter')");
  }

  const targetTab = await resolveTargetTab(params.tabId);
  const normalized = shortcut.trim();

  const browserAction = await handleNativeBrowserShortcut(normalized, targetTab);
  if (browserAction.handled) {
    return {
      shortcut: normalized,
      executedVia: "chrome_native_api",
      result: browserAction.result
    };
  }

  await ensureDebuggerAttached(targetTab.id);
  const cdpResult = await dispatchCDPShortcut(targetTab.id, normalized);
  return {
    shortcut: normalized,
    executedVia: "cdp_dispatchKeyEvent",
    result: cdpResult
  };
}

async function handleNativeBrowserShortcut(shortcut, targetTab) {
  const s = shortcut.toLowerCase().replace(/\s+/g, "");

  if (s === "ctrl+t" || s === "cmd+t" || s === "meta+t") {
    const newTab = await chrome.tabs.create({ active: true });
    return { handled: true, result: { action: "newTab", tabId: newTab.id } };
  }

  if (s === "ctrl+w" || s === "cmd+w" || s === "meta+w") {
    await chrome.tabs.remove(targetTab.id);
    return { handled: true, result: { action: "closeTab", closedTabId: targetTab.id } };
  }

  if (s === "ctrl+shift+t" || s === "cmd+shift+t" || s === "meta+shift+t") {
    if (chrome.sessions && chrome.sessions.restore) {
      const restored = await chrome.sessions.restore();
      return { handled: true, result: { action: "restoreTab", restored } };
    }
  }

  if (s === "ctrl+tab") {
    const tabs = await chrome.tabs.query({ windowId: targetTab.windowId });
    if (tabs.length > 1) {
      const currentIdx = tabs.findIndex(t => t.id === targetTab.id);
      const nextIdx = (currentIdx + 1) % tabs.length;
      await chrome.tabs.update(tabs[nextIdx].id, { active: true });
      return { handled: true, result: { action: "cycleTabNext", activeTabId: tabs[nextIdx].id } };
    }
  }

  if (s === "ctrl+shift+tab") {
    const tabs = await chrome.tabs.query({ windowId: targetTab.windowId });
    if (tabs.length > 1) {
      const currentIdx = tabs.findIndex(t => t.id === targetTab.id);
      const prevIdx = (currentIdx - 1 + tabs.length) % tabs.length;
      await chrome.tabs.update(tabs[prevIdx].id, { active: true });
      return { handled: true, result: { action: "cycleTabPrev", activeTabId: tabs[prevIdx].id } };
    }
  }

  if (s === "ctrl+r" || s === "cmd+r" || s === "f5") {
    await chrome.tabs.reload(targetTab.id);
    return { handled: true, result: { action: "reloadTab", tabId: targetTab.id } };
  }

  if (s === "alt+left" || s === "cmd+left") {
    await chrome.tabs.goBack(targetTab.id);
    return { handled: true, result: { action: "goBack", tabId: targetTab.id } };
  }

  if (s === "alt+right" || s === "cmd+right") {
    await chrome.tabs.goForward(targetTab.id);
    return { handled: true, result: { action: "goForward", tabId: targetTab.id } };
  }

  return { handled: false };
}

async function dispatchCDPShortcut(tabId, shortcut) {
  const parts = shortcut.split("+").map(p => p.trim());
  let modifiers = 0; // Alt=1, Ctrl=2, Meta=4, Shift=8
  let key = "";

  for (const part of parts) {
    const p = part.toLowerCase();
    if (p === "alt") modifiers |= 1;
    else if (p === "ctrl" || p === "control") modifiers |= 2;
    else if (p === "meta" || p === "cmd" || p === "command") modifiers |= 4;
    else if (p === "shift") modifiers |= 8;
    else {
      key = part;
    }
  }

  const keyMapping = getKeyMetadata(key);

  await chrome.debugger.sendCommand({ tabId }, "Input.dispatchKeyEvent", {
    type: "rawKeyDown",
    modifiers,
    windowsVirtualKeyCode: keyMapping.keyCode,
    key: keyMapping.key,
    code: keyMapping.code
  });

  await chrome.debugger.sendCommand({ tabId }, "Input.dispatchKeyEvent", {
    type: "keyUp",
    modifiers,
    windowsVirtualKeyCode: keyMapping.keyCode,
    key: keyMapping.key,
    code: keyMapping.code
  });

  return { key: keyMapping.key, keyCode: keyMapping.keyCode, modifiers };
}

function getKeyMetadata(keyStr) {
  const k = keyStr.toUpperCase();
  if (k.length === 1 && k >= "A" && k <= "Z") {
    return { key: keyStr, code: `Key${k}`, keyCode: k.charCodeAt(0) };
  }
  if (k.length === 1 && k >= "0" && k <= "9") {
    return { key: keyStr, code: `Digit${k}`, keyCode: k.charCodeAt(0) };
  }

  const specialKeys = {
    "ENTER": { key: "Enter", code: "Enter", keyCode: 13 },
    "RETURN": { key: "Enter", code: "Enter", keyCode: 13 },
    "ESCAPE": { key: "Escape", code: "Escape", keyCode: 27 },
    "ESC": { key: "Escape", code: "Escape", keyCode: 27 },
    "TAB": { key: "Tab", code: "Tab", keyCode: 9 },
    "BACKSPACE": { key: "Backspace", code: "Backspace", keyCode: 8 },
    "DELETE": { key: "Delete", code: "Delete", keyCode: 46 },
    "SPACE": { key: " ", code: "Space", keyCode: 32 },
    "ARROWUP": { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
    "UP": { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
    "ARROWDOWN": { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
    "DOWN": { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
    "ARROWLEFT": { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
    "LEFT": { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
    "ARROWRIGHT": { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
    "RIGHT": { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
    "PAGEUP": { key: "PageUp", code: "PageUp", keyCode: 33 },
    "PAGEDOWN": { key: "PageDown", code: "PageDown", keyCode: 34 },
    "HOME": { key: "Home", code: "Home", keyCode: 36 },
    "END": { key: "End", code: "End", keyCode: 35 },
    "F1": { key: "F1", code: "F1", keyCode: 112 },
    "F2": { key: "F2", code: "F2", keyCode: 113 },
    "F3": { key: "F3", code: "F3", keyCode: 114 },
    "F4": { key: "F4", code: "F4", keyCode: 115 },
    "F5": { key: "F5", code: "F5", keyCode: 116 },
    "F6": { key: "F6", code: "F6", keyCode: 117 },
    "F7": { key: "F7", code: "F7", keyCode: 118 },
    "F8": { key: "F8", code: "F8", keyCode: 119 },
    "F9": { key: "F9", code: "F9", keyCode: 120 },
    "F10": { key: "F10", code: "F10", keyCode: 121 },
    "F11": { key: "F11", code: "F11", keyCode: 122 },
    "F12": { key: "F12", code: "F12", keyCode: 123 }
  };

  if (specialKeys[k]) {
    return specialKeys[k];
  }

  return { key: keyStr, code: keyStr, keyCode: keyStr.charCodeAt(0) || 0 };
}

// 10. browser_navigate
function waitForTabComplete(tabId, timeoutMs = 10000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (timedOut) => {
      if (done) return;
      done = true;
      chrome.tabs.onUpdated.removeListener(listener);
      clearTimeout(timer);
      resolve({ timedOut });
    };

    const listener = (updatedTabId, changeInfo) => {
      if (updatedTabId === tabId && changeInfo.status === "complete") {
        finish(false);
      }
    };

    const timer = setTimeout(() => finish(true), timeoutMs);
    chrome.tabs.onUpdated.addListener(listener);
  });
}

async function handleBrowserNavigate(params) {
  const { url, waitForLoad = true } = params;
  if (!url) throw new Error("url is required for browser_navigate");

  const targetTab = await resolveTargetTab(params.tabId);
  const action = url.toLowerCase().trim();

  if (action === "back") {
    const waitPromise = waitForLoad ? waitForTabComplete(targetTab.id) : null;
    await chrome.tabs.goBack(targetTab.id);
    if (waitPromise) await waitPromise;
    return { navigated: "back", tabId: targetTab.id };
  }

  if (action === "forward") {
    const waitPromise = waitForLoad ? waitForTabComplete(targetTab.id) : null;
    await chrome.tabs.goForward(targetTab.id);
    if (waitPromise) await waitPromise;
    return { navigated: "forward", tabId: targetTab.id };
  }

  if (action === "reload") {
    const waitPromise = waitForLoad ? waitForTabComplete(targetTab.id) : null;
    await chrome.tabs.reload(targetTab.id);
    if (waitPromise) await waitPromise;
    return { navigated: "reload", tabId: targetTab.id };
  }

  let targetUrl = url;
  if (!/^https?:\/\//i.test(targetUrl) && !/^about:/i.test(targetUrl) && !/^chrome:\/\//i.test(targetUrl)) {
    targetUrl = "https://" + targetUrl;
  }

  const waitPromise = waitForLoad ? waitForTabComplete(targetTab.id) : null;
  await chrome.tabs.update(targetTab.id, { url: targetUrl });
  if (waitPromise) await waitPromise;
  const updated = await chrome.tabs.get(targetTab.id);
  return { navigated: updated.url || targetUrl, title: updated.title || "", tabId: targetTab.id };
}

// -------------------------------------------------------------
// New High-Speed & Diagnostic Tools
// -------------------------------------------------------------

// 11. browser_read_page: compact accessibility tree + readable text
async function handleBrowserReadPage(params) {
  const targetTab = await resolveTargetTab(params.tabId);
  await ensureDebuggerAttached(targetTab.id);

  const mode = (params.mode || "both").toLowerCase(); // "accessibility" | "text" | "both"
  const maxChars = typeof params.maxChars === "number" ? Math.min(30000, Math.max(500, params.maxChars)) : 12000;

  let treeText = "";
  let pageText = "";

  if (mode === "accessibility" || mode === "both") {
    const axRes = await chrome.debugger.sendCommand({ tabId: targetTab.id }, "Accessibility.getFullAXTree", {
      depth: 8
    });
    const nodes = axRes.nodes || [];
    const lines = [];
    const skipRoles = new Set(["none", "generic", "InlineTextBox", "StaticText", "LineBreak"]);
    for (const n of nodes) {
      if (n.ignored) continue;
      const role = n.role?.value || "";
      const name = (n.name?.value || "").replace(/\s+/g, " ").trim();
      const value = n.value?.value !== undefined ? String(n.value.value) : "";
      if (skipRoles.has(role) && !name) continue;
      if (!name && !value && role === "RootWebArea") {
        lines.push(`[RootWebArea] ${targetTab.title || ""}`);
        continue;
      }
      if (!name && !value && !["textbox", "combobox", "checkbox", "radio", "slider"].includes(role)) continue;

      const props = [];
      for (const p of n.properties || []) {
        if (["focused", "disabled", "checked", "selected", "expanded", "required"].includes(p.name) && p.value?.value) {
          props.push(p.name);
        }
      }
      const propStr = props.length ? ` (${props.join(",")})` : "";
      const valStr = value ? ` = ${JSON.stringify(value.slice(0, 80))}` : "";
      lines.push(`[${role}] ${name.slice(0, 120)}${valStr}${propStr}`);
      if (lines.join("\n").length >= maxChars) break;
    }
    treeText = lines.join("\n").slice(0, maxChars);
  }

  if (mode === "text" || mode === "both") {
    const evalRes = await chrome.debugger.sendCommand(
      { tabId: targetTab.id },
      "Runtime.evaluate",
      {
        expression: `(() => {
          const main = document.querySelector('main, article, [role="main"]') || document.body;
          const raw = (main && main.innerText) ? main.innerText : '';
          return raw.replace(/\\n{3,}/g, '\\n\\n').trim().slice(0, ${maxChars});
        })()`,
        returnByValue: true
      }
    );
    pageText = evalRes.result?.value || "";
  }

  return {
    tabId: targetTab.id,
    url: targetTab.url,
    title: targetTab.title,
    ...(treeText ? { accessibilityTree: treeText } : {}),
    ...(pageText ? { text: pageText } : {})
  };
}

// 12. browser_find: semantic search for elements by text/role/aria-label/placeholder
async function handleBrowserFind(params) {
  const { query, limit = 20 } = params;
  if (!query) throw new Error("query is required for browser_find");

  const targetTab = await resolveTargetTab(params.tabId);
  await ensureDebuggerAttached(targetTab.id);

  const maxResults = Math.min(50, Math.max(1, limit));
  const evalRes = await chrome.debugger.sendCommand(
    { tabId: targetTab.id },
    "Runtime.evaluate",
    {
      expression: `(() => {
        const q = ${JSON.stringify(query)}.toLowerCase();
        const all = document.querySelectorAll('*');
        const matches = [];

        function getCssSelector(el) {
          if (el.id) return '#' + CSS.escape(el.id);
          const testId = el.getAttribute('data-testid');
          if (testId) return '[data-testid="' + testId.replace(/"/g, '\\\\"') + '"]';
          const name = el.getAttribute('name');
          if (name) return el.tagName.toLowerCase() + '[name="' + name.replace(/"/g, '\\\\"') + '"]';
          const parts = [];
          let cur = el;
          while (cur && cur.nodeType === 1 && parts.length < 4) {
            let part = cur.tagName.toLowerCase();
            if (cur.parentElement) {
              const siblings = Array.from(cur.parentElement.children).filter(c => c.tagName === cur.tagName);
              if (siblings.length > 1) {
                part += ':nth-of-type(' + (siblings.indexOf(cur) + 1) + ')';
              }
            }
            parts.unshift(part);
            cur = cur.parentElement;
          }
          return parts.join(' > ');
        }

        for (const el of all) {
          const rect = el.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) continue;
          const style = window.getComputedStyle(el);
          if (style.visibility === 'hidden' || style.display === 'none') continue;

          const directText = Array.from(el.childNodes)
            .filter(n => n.nodeType === 3)
            .map(n => n.textContent)
            .join(' ')
            .trim();
          const label = el.getAttribute('aria-label') || '';
          const placeholder = el.getAttribute('placeholder') || '';
          const title = el.getAttribute('title') || '';
          const alt = el.getAttribute('alt') || '';
          const val = (typeof el.value === 'string') ? el.value : '';
          const fullText = (el.innerText || '').trim();

          const hay = [directText, label, placeholder, title, alt, val].join(' ').toLowerCase();
          const matchesDirect = hay.includes(q);
          const matchesLeaf = el.children.length === 0 && fullText.toLowerCase().includes(q);

          if (matchesDirect || matchesLeaf) {
            matches.push({
              tag: el.tagName.toLowerCase(),
              text: (directText || fullText || label || placeholder || title || alt || val).replace(/\\s+/g, ' ').trim().slice(0, 120),
              selector: getCssSelector(el),
              x: Math.round(rect.left + rect.width / 2),
              y: Math.round(rect.top + rect.height / 2),
              inViewport: rect.bottom >= 0 && rect.top <= window.innerHeight && rect.right >= 0 && rect.left <= window.innerWidth,
              role: el.getAttribute('role') || undefined
            });
            if (matches.length >= ${maxResults}) break;
          }
        }
        return matches;
      })()`,
      returnByValue: true
    }
  );

  if (evalRes.exceptionDetails) {
    throw new Error(`Find script error: ${evalRes.exceptionDetails.text}`);
  }

  return {
    tabId: targetTab.id,
    query,
    matches: evalRes.result?.value || []
  };
}

// 13. browser_fill: focus input (by selector or x/y), optionally clear, and insert text
async function handleBrowserFill(params) {
  let { x, y, selector, text, clear = true, pressEnter = false } = params;
  if (text === undefined || text === null) {
    throw new Error("text is required for browser_fill");
  }

  const targetTab = await resolveTargetTab(params.tabId);
  await ensureDebuggerAttached(targetTab.id);

  if (selector && (x === undefined || y === undefined)) {
    const pt = await resolveSelectorCenter(targetTab.id, selector);
    x = pt.x;
    y = pt.y;
  }

  if (x === undefined || y === undefined) {
    throw new Error("Either selector or (x, y) coordinates are required for browser_fill");
  }

  // Click to focus
  await handleBrowserClick({ tabId: targetTab.id, x, y, button: "left", clickCount: 1 });

  if (clear) {
    // Select all and delete via CDP
    await handleBrowserShortcut({ tabId: targetTab.id, shortcut: "Ctrl+A" });
    await handleBrowserShortcut({ tabId: targetTab.id, shortcut: "Backspace" });
  }

  if (text.length > 0) {
    await chrome.debugger.sendCommand({ tabId: targetTab.id }, "Input.insertText", { text: String(text) });
  }

  if (pressEnter) {
    await handleBrowserShortcut({ tabId: targetTab.id, shortcut: "Enter" });
  }

  return { filled: true, x, y, length: String(text).length, pressEnter };
}

// 14. browser_select: select an option in a <select> dropdown by value, label, or index
async function handleBrowserSelect(params) {
  const { selector, value, label, index } = params;
  if (!selector) throw new Error("selector is required for browser_select");

  const targetTab = await resolveTargetTab(params.tabId);
  await ensureDebuggerAttached(targetTab.id);

  const evalRes = await chrome.debugger.sendCommand(
    { tabId: targetTab.id },
    "Runtime.evaluate",
    {
      expression: `(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el || el.tagName.toLowerCase() !== 'select') {
          return { ok: false, error: 'Select element not found: ' + ${JSON.stringify(selector)} };
        }
        const opts = Array.from(el.options);
        let targetIdx = -1;
        if (${JSON.stringify(value ?? null)} !== null) {
          targetIdx = opts.findIndex(o => o.value === ${JSON.stringify(value ?? "")});
        } else if (${JSON.stringify(label ?? null)} !== null) {
          const lbl = ${JSON.stringify(label ?? "")}.toLowerCase();
          targetIdx = opts.findIndex(o => (o.textContent || '').trim().toLowerCase() === lbl);
        } else if (${typeof index === "number" ? index : -1} >= 0) {
          targetIdx = ${typeof index === "number" ? index : -1};
        }
        if (targetIdx < 0 || targetIdx >= opts.length) {
          return { ok: false, error: 'Matching option not found' };
        }
        el.selectedIndex = targetIdx;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return { ok: true, value: el.value, label: (opts[targetIdx].textContent || '').trim(), index: targetIdx };
      })()`,
      returnByValue: true
    }
  );

  const val = evalRes.result?.value;
  if (!val?.ok) {
    throw new Error(val?.error || "Failed to select option");
  }
  return val;
}

// 15. browser_wait: wait for selector, text, or fixed ms delay
async function handleBrowserWait(params) {
  const { selector, text, timeoutMs = 10000, ms } = params;
  const targetTab = await resolveTargetTab(params.tabId);

  if (typeof ms === "number" && !selector && !text) {
    const delay = Math.min(15000, Math.max(50, ms));
    await new Promise((r) => setTimeout(r, delay));
    return { waitedMs: delay };
  }

  await ensureDebuggerAttached(targetTab.id);
  const maxWait = Math.min(20000, Math.max(200, timeoutMs));
  const deadline = Date.now() + maxWait;

  while (Date.now() < deadline) {
    const res = await chrome.debugger.sendCommand(
      { tabId: targetTab.id },
      "Runtime.evaluate",
      {
        expression: `(() => {
          if (${JSON.stringify(selector || "")}) {
            const el = document.querySelector(${JSON.stringify(selector || "")});
            if (!el) return false;
            const r = el.getBoundingClientRect();
            const s = window.getComputedStyle(el);
            return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
          }
          if (${JSON.stringify(text || "")}) {
            return (document.body?.innerText || '').includes(${JSON.stringify(text || "")});
          }
          return document.readyState === 'complete';
        })()`,
        returnByValue: true
      }
    );
    if (res.result?.value === true) {
      return { satisfied: true, selector: selector || undefined, text: text || undefined };
    }
    await new Promise((r) => setTimeout(r, 200));
  }

  throw new Error(`Timed out after ${maxWait}ms waiting for ${selector || text || "page ready"}`);
}

// 16. browser_eval: execute JavaScript in page context and return value
async function handleBrowserEval(params) {
  const { expression } = params;
  if (!expression) throw new Error("expression is required for browser_eval");

  const targetTab = await resolveTargetTab(params.tabId);
  await ensureDebuggerAttached(targetTab.id);

  const evalRes = await chrome.debugger.sendCommand(
    { tabId: targetTab.id },
    "Runtime.evaluate",
    {
      expression: `(async () => { ${expression.includes("return ") ? expression : "return (" + expression + ")"} })()`,
      awaitPromise: true,
      returnByValue: true
    }
  );

  if (evalRes.exceptionDetails) {
    const msg = evalRes.exceptionDetails.exception?.description || evalRes.exceptionDetails.text || "Evaluation error";
    throw new Error(msg);
  }

  return {
    tabId: targetTab.id,
    result: evalRes.result?.value ?? null
  };
}

// 17. browser_console_logs: read buffered console logs/errors
async function handleBrowserConsoleLogs(params) {
  const { level, clear = false, limit = 50 } = params;
  const targetTab = await resolveTargetTab(params.tabId);
  await ensureDebuggerAttached(targetTab.id);

  let logs = consoleLogs.get(targetTab.id) || [];
  if (level) {
    const lvl = level.toLowerCase();
    logs = logs.filter((l) => l.level.toLowerCase() === lvl);
  }
  const sliced = logs.slice(-Math.min(150, Math.max(1, limit)));
  if (clear) {
    consoleLogs.set(targetTab.id, []);
  }

  return {
    tabId: targetTab.id,
    count: sliced.length,
    logs: sliced
  };
}

// 18. browser_network_logs: enable Network domain (if needed) and read buffered requests
async function handleBrowserNetworkLogs(params) {
  const { urlFilter, clear = false, limit = 50 } = params;
  const targetTab = await resolveTargetTab(params.tabId);
  await ensureDebuggerAttached(targetTab.id);

  if (!networkEnabledTabs.has(targetTab.id)) {
    await chrome.debugger.sendCommand({ tabId: targetTab.id }, "Network.enable");
    networkEnabledTabs.add(targetTab.id);
  }

  const map = networkLogs.get(targetTab.id);
  let entries = map ? Array.from(map.values()) : [];
  if (urlFilter) {
    const f = urlFilter.toLowerCase();
    entries = entries.filter((e) => e.url.toLowerCase().includes(f));
  }
  const sliced = entries.slice(-Math.min(150, Math.max(1, limit)));
  if (clear && map) {
    map.clear();
  }

  return {
    tabId: targetTab.id,
    count: sliced.length,
    requests: sliced
  };
}

// 19. browser_cookies: get or delete cookies for the current tab via CDP
async function handleBrowserCookies(params) {
  const { action = "get", name, url } = params;
  const targetTab = await resolveTargetTab(params.tabId);
  await ensureDebuggerAttached(targetTab.id);

  const targetUrl = url || targetTab.url;
  if (action === "delete") {
    if (!name) throw new Error("name is required when action is 'delete'");
    await chrome.debugger.sendCommand({ tabId: targetTab.id }, "Network.deleteCookies", {
      name,
      url: targetUrl
    });
    return { deleted: name, url: targetUrl };
  }

  const res = await chrome.debugger.sendCommand({ tabId: targetTab.id }, "Network.getCookies", {
    urls: [targetUrl]
  });
  return {
    tabId: targetTab.id,
    url: targetUrl,
    cookies: (res.cookies || []).map((c) => ({
      name: c.name,
      value: c.value,
      domain: c.domain,
      path: c.path,
      httpOnly: c.httpOnly,
      secure: c.secure
    }))
  };
}

// -------------------------------------------------------------
// Communication with Popup UI
// -------------------------------------------------------------
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.type === "getStatus") {
    chrome.storage.local.get({
      enabled: false,
      deviceAllowed: false,
      serverUrl: "",
      token: ""
    }, (cfg) => {
      sendResponse({
        status: currentStatus,
        attachedCount: attachedTabs.size,
        errorMessage: lastErrorMessage,
        enabled: cfg.enabled,
        deviceAllowed: cfg.deviceAllowed,
        paired: !!(cfg.serverUrl && cfg.token)
      });
    });
    return true;
  }

  if (request.type === "toggleState") {
    chrome.storage.local.set({ enabled: request.enabled }, () => {
      if (request.enabled) {
        chrome.storage.local.get({ serverUrl: "", token: "", deviceAllowed: false }, (cfg) => {
          if (cfg.deviceAllowed && cfg.serverUrl) {
            connectWebSocket(cfg.serverUrl, cfg.token);
            startKeepAlive();
          } else {
            currentStatus = !cfg.deviceAllowed ? "blocked" : "off";
          }
          sendResponse({ status: currentStatus, attachedCount: attachedTabs.size });
        });
      } else {
        currentStatus = "off";
        lastErrorMessage = "";
        stopKeepAlive();
        if (ws) {
          try { ws.close(); } catch (e) {}
          ws = null;
        }
        detachAllDebuggers();
        sendResponse({ status: "off", attachedCount: 0 });
      }
    });
    return true;
  }

  if (request.type === "setDeviceAllowed") {
    chrome.storage.local.set({ deviceAllowed: request.allowed }, () => {
      chrome.storage.local.get({ enabled: false, serverUrl: "", token: "" }, (cfg) => {
        if (request.allowed && cfg.enabled && cfg.serverUrl) {
          connectWebSocket(cfg.serverUrl, cfg.token);
          startKeepAlive();
        } else if (!request.allowed) {
          currentStatus = "blocked";
          lastErrorMessage = "Device access not allowed.";
          stopKeepAlive();
          if (ws) {
            try { ws.close(); } catch (e) {}
            ws = null;
          }
          detachAllDebuggers();
        }
        sendResponse({ status: currentStatus });
      });
    });
    return true;
  }

  if (request.type === "reconnect") {
    chrome.storage.local.get({ serverUrl: "", token: "" }, (cfg) => {
      if (cfg.serverUrl) {
        connectWebSocket(cfg.serverUrl, cfg.token);
      }
      sendResponse({ status: currentStatus });
    });
    return true;
  }
});