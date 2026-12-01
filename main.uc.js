(() => {
  "use strict";

  const LOG_PREFIX = "[ZenTurboDL]";

  if (window.__zenTurboDlLoaded) {
    console.log(LOG_PREFIX, "Already loaded in window:", window.location.href);
    return;
  }
  window.__zenTurboDlLoaded = true;
  console.log(LOG_PREFIX, "Script loaded in", window.location.href);

  const { Downloads } = ChromeUtils.importESModule(
    "resource://gre/modules/Downloads.sys.mjs"
  );
  const { Services } = ChromeUtils.importESModule(
    "resource://gre/modules/Services.sys.mjs"
  );

  const PREF_RPC_URL = "mod.turbodl.rpcUrl";
  const PREF_MIN_SIZE_MB = "mod.turbodl.minSizeMb";
  const PREF_CONNECTIONS = "mod.turbodl.connections";

  const DEFAULT_RPC_URL = "http://localhost:6800/jsonrpc";
  const DEFAULT_MIN_SIZE_MB = 10;
  const DEFAULT_CONNECTIONS = 16;

  const HUD_ID = "zen-turbo-hud";
  const HTML_NS = "http://www.w3.org/1999/xhtml";
  const POLL_INTERVAL_MS = 1000;
  const RPC_TIMEOUT_MS = 3000;
  const MAX_POLL_ERRORS = 3;

  const handledDownloads = new WeakSet();
  const deferredDownloads = new WeakSet();
  const trackedGids = new Set();

  let downloadList = null;
  let downloadView = null;
  let pollTimer = null;
  let pollInFlight = false;
  let consecutivePollErrors = 0;
  let rpcRequestId = 0;
  let cleanedUp = false;
  let startupObserver = null;

  function getPrefString(name, fallback) {
    try {
      const prefType = Services.prefs.getPrefType(name);
      if (prefType === Services.prefs.PREF_STRING) {
        const value = Services.prefs.getStringPref(name, fallback).trim();
        if (value.length > 0) {
          return value;
        }
        return fallback;
      }
      if (prefType === Services.prefs.PREF_INT) {
        return String(Services.prefs.getIntPref(name));
      }
    } catch (error) {
      console.error(LOG_PREFIX, "Failed reading pref", name, error);
      return fallback;
    }
    return fallback;
  }

  function getSettings() {
    const rpcUrl = getPrefString(PREF_RPC_URL, DEFAULT_RPC_URL);

    const rawMinSize = Number(
      getPrefString(PREF_MIN_SIZE_MB, String(DEFAULT_MIN_SIZE_MB))
    );
    let minSizeMb = DEFAULT_MIN_SIZE_MB;
    if (Number.isFinite(rawMinSize) && rawMinSize >= 0) {
      minSizeMb = rawMinSize;
    }

    const rawConnections = Number.parseInt(
      getPrefString(PREF_CONNECTIONS, String(DEFAULT_CONNECTIONS)),
      10
    );
    let connections = DEFAULT_CONNECTIONS;
    if (Number.isFinite(rawConnections)) {
      connections = Math.min(16, Math.max(1, rawConnections));
    }

    return {
      rpcUrl,
      minSizeMb,
      connections,
    };
  }

  function parseHttpUrl(rawUrl) {
    if (typeof rawUrl !== "string" || rawUrl.length === 0) {
      return null;
    }
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        return parsed;
      }
    } catch (_error) {
      return null;
    }
    return null;
  }

  function collectCookies(rawCookies) {
    const cookies = [];
    if (!rawCookies) {
      return cookies;
    }
    if (typeof rawCookies[Symbol.iterator] === "function") {
      for (const cookie of rawCookies) {
        cookies.push(cookie);
      }
      return cookies;
    }
    if (typeof rawCookies.hasMoreElements === "function") {
      while (rawCookies.hasMoreElements()) {
        const nextCookie = rawCookies.getNext();
        if (nextCookie && typeof nextCookie.QueryInterface === "function") {
          cookies.push(nextCookie.QueryInterface(Ci.nsICookie));
        } else if (nextCookie) {
          cookies.push(nextCookie);
        }
      }
    }
    return cookies;
  }

  function extractCookieHeader(parsedUrl, source) {
    if (!Services.cookies || !parsedUrl) {
      return { header: "", count: 0 };
    }
    const originAttributes = {};
    if (source && typeof source.userContextId === "number") {
      originAttributes.userContextId = source.userContextId;
    }
    if (source && source.isPrivate) {
      originAttributes.privateBrowsingId = 1;
    }

    let rawCookies = null;
    try {
      rawCookies = Services.cookies.getCookiesFromHost(
        parsedUrl.hostname,
        originAttributes
      );
    } catch (error) {
      console.error(LOG_PREFIX, "Services.cookies.getCookiesFromHost failed:", error);
      return { header: "", count: 0 };
    }

    const isHttps = parsedUrl.protocol === "https:";
    const requestPath = parsedUrl.pathname || "/";
    const pairs = [];

    for (const cookie of collectCookies(rawCookies)) {
      if (!cookie || !cookie.name) {
        continue;
      }
      if (cookie.isSecure && !isHttps) {
        continue;
      }
      if (cookie.path && !requestPath.startsWith(cookie.path)) {
        continue;
      }
      pairs.push(cookie.name + "=" + cookie.value);
    }

    return {
      header: pairs.join("; "),
      count: pairs.length,
    };
  }

  function extractRefererHeader(source) {
    if (!source) {
      return "";
    }
    if (source.referrerInfo) {
      const computed = source.referrerInfo.computedReferrer;
      if (computed && typeof computed.spec === "string" && computed.spec.length > 0) {
        return computed.spec;
      }
      const original = source.referrerInfo.originalReferrer;
      if (original && typeof original.spec === "string" && original.spec.length > 0) {
        return original.spec;
      }
    }
    if (typeof source.referrer === "string" && source.referrer.length > 0) {
      return source.referrer;
    }
    return "";
  }

  function extractTargetPaths(targetPath) {
    if (typeof targetPath !== "string" || targetPath.length === 0) {
      return null;
    }
    const lastForward = targetPath.lastIndexOf("/");
    const lastBack = targetPath.lastIndexOf("\\");
    const separatorIndex = Math.max(lastForward, lastBack);
    if (separatorIndex <= 0 || separatorIndex >= targetPath.length - 1) {
      return null;
    }
    return {
      dir: targetPath.slice(0, separatorIndex),
      out: targetPath.slice(separatorIndex + 1),
    };
  }

  function buildHeaders(parsedUrl, source) {
    const headers = [];
    const cookieResult = extractCookieHeader(parsedUrl, source);
    if (cookieResult.header.length > 0) {
      headers.push("Cookie: " + cookieResult.header);
    }
    const refererHeader = extractRefererHeader(source);
    if (refererHeader.length > 0) {
      headers.push("Referer: " + refererHeader);
    }
    console.log(
      LOG_PREFIX,
      "Header extraction:",
      "url=" + parsedUrl.href,
      "cookieCount=" + String(cookieResult.count),
      "hasReferer=" + String(refererHeader.length > 0)
    );
    return headers;
  }

  function getFetchContext() {
    try {
      if (typeof Cu !== "undefined" && typeof Cu.getGlobalForObject === "function") {
        const systemGlobal = Cu.getGlobalForObject(Services);
        if (
          systemGlobal &&
          typeof systemGlobal.fetch === "function" &&
          typeof systemGlobal.AbortController === "function"
        ) {
          return {
            fetchFn: systemGlobal.fetch.bind(systemGlobal),
            AbortControllerCtor: systemGlobal.AbortController,
            label: "system-global",
          };
        }
      }
    } catch (error) {
      console.error(LOG_PREFIX, "Unable to resolve system global fetch:", error);
    }
    return {
      fetchFn: window.fetch.bind(window),
      AbortControllerCtor: window.AbortController,
      label: "window",
    };
  }

  async function callAria2(rpcUrl, method, params) {
    rpcRequestId += 1;
    const fetchContext = getFetchContext();
    const controller = new fetchContext.AbortControllerCtor();
    const timeoutId = window.setTimeout(() => {
      controller.abort();
    }, RPC_TIMEOUT_MS);

    try {
      const response = await fetchContext.fetchFn(rpcUrl, {
        method: "POST",
        credentials: "omit",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "zen-turbo-dl-" + String(rpcRequestId),
          method,
          params,
        }),
        signal: controller.signal,
      });

      if (!response.ok) {
        throw new Error("aria2 RPC HTTP " + String(response.status));
      }

      const payload = await response.json();
      if (payload && payload.error) {
        const message = payload.error.message || "aria2 RPC error";
        throw new Error(message);
      }

      return payload.result;
    } finally {
      window.clearTimeout(timeoutId);
    }
  }

  function formatSpeed(bytesPerSec) {
    const numeric = Number(bytesPerSec);
    if (!Number.isFinite(numeric) || numeric <= 0) {
      return "0 B/s";
    }
    const units = ["B/s", "KB/s", "MB/s", "GB/s"];
    let value = numeric;
    let unitIndex = 0;
    while (value >= 1024 && unitIndex < units.length - 1) {
      value /= 1024;
      unitIndex += 1;
    }
    if (unitIndex === 0) {
      return String(Math.round(value)) + " " + units[unitIndex];
    }
    return value.toFixed(1) + " " + units[unitIndex];
  }

  function extractItemName(item) {
    if (item && Array.isArray(item.files) && item.files.length > 0) {
      const firstFile = item.files[0];
      if (firstFile && typeof firstFile.path === "string" && firstFile.path.length > 0) {
        const paths = extractTargetPaths(firstFile.path);
        if (paths && paths.out) {
          return paths.out;
        }
        return firstFile.path;
      }
      if (firstFile && Array.isArray(firstFile.uris) && firstFile.uris.length > 0) {
        const firstUri = firstFile.uris[0];
        if (firstUri && typeof firstUri.uri === "string") {
          const parsed = parseHttpUrl(firstUri.uri);
          if (parsed) {
            const segments = parsed.pathname.split("/").filter((part) => part.length > 0);
            if (segments.length > 0) {
              return decodeURIComponent(segments[segments.length - 1]);
            }
          }
        }
      }
    }
    return "Download";
  }

  function computePercent(completedLength, totalLength) {
    const completed = Number(completedLength);
    const total = Number(totalLength);
    if (!Number.isFinite(completed) || !Number.isFinite(total) || total <= 0) {
      return 0;
    }
    const rawPercent = Math.round((completed / total) * 100);
    return Math.min(100, Math.max(0, rawPercent));
  }

  function getHudContainer() {
    if (document.body) {
      return document.body;
    }
    if (document.documentElement) {
      return document.documentElement;
    }
    return null;
  }

  function ensureHud() {
    const existing = document.getElementById(HUD_ID);
    if (existing) {
      return existing;
    }
    const container = getHudContainer();
    if (!container) {
      console.error(LOG_PREFIX, "HUD container unavailable (no document.body or documentElement)");
      return null;
    }

    const hud = document.createElementNS(HTML_NS, "div");
    hud.id = HUD_ID;
    hud.hidden = true;

    const header = document.createElementNS(HTML_NS, "div");
    header.className = "zen-turbo-header";
    header.textContent = "Zen Turbo DL";

    const list = document.createElementNS(HTML_NS, "div");
    list.className = "zen-turbo-list";

    hud.appendChild(header);
    hud.appendChild(list);

    container.appendChild(hud);
    console.log(LOG_PREFIX, "HUD injected into", container.tagName);
    return hud;
  }

  function hideHud() {
    const hud = document.getElementById(HUD_ID);
    if (!hud) {
      return;
    }
    hud.hidden = true;
    hud.classList.remove("is-visible");
    const list = hud.querySelector(".zen-turbo-list");
    if (list) {
      list.textContent = "";
    }
  }

  function renderHud(items) {
    const hud = ensureHud();
    if (!hud) {
      return;
    }
    const list = hud.querySelector(".zen-turbo-list");
    if (!list) {
      return;
    }
    list.textContent = "";

    for (const item of items) {
      const percent = computePercent(item.completedLength, item.totalLength);
      const speedText = formatSpeed(item.downloadSpeed);
      const filename = extractItemName(item);

      const row = document.createElementNS(HTML_NS, "div");
      row.className = "zen-turbo-item";

      const topLine = document.createElementNS(HTML_NS, "div");
      topLine.className = "zen-turbo-row";

      const nameEl = document.createElementNS(HTML_NS, "span");
      nameEl.className = "zen-turbo-name";
      nameEl.textContent = filename;
      nameEl.title = filename;

      const metaEl = document.createElementNS(HTML_NS, "span");
      metaEl.className = "zen-turbo-meta";
      metaEl.textContent = String(percent) + "% · " + speedText;

      topLine.appendChild(nameEl);
      topLine.appendChild(metaEl);

      const track = document.createElementNS(HTML_NS, "div");
      track.className = "zen-turbo-track";

      const fill = document.createElementNS(HTML_NS, "div");
      fill.className = "zen-turbo-fill";
      fill.style.width = String(percent) + "%";

      track.appendChild(fill);
      row.appendChild(topLine);
      row.appendChild(track);
      list.appendChild(row);
    }

    hud.hidden = false;
    hud.classList.add("is-visible");
  }

  function stopPolling() {
    if (pollTimer !== null) {
      window.clearInterval(pollTimer);
      pollTimer = null;
    }
    consecutivePollErrors = 0;
    hideHud();
  }

  async function pollActiveDownloads() {
    if (pollInFlight) {
      return;
    }
    if (trackedGids.size === 0) {
      stopPolling();
      return;
    }

    pollInFlight = true;
    try {
      const settings = getSettings();
      const activeList = await callAria2(settings.rpcUrl, "aria2.tellActive", [
        ["gid", "totalLength", "completedLength", "downloadSpeed", "files"],
      ]);
      consecutivePollErrors = 0;

      const activeItems = [];
      const activeGids = new Set();
      if (Array.isArray(activeList)) {
        for (const item of activeList) {
          if (item && typeof item.gid === "string" && trackedGids.has(item.gid)) {
            activeGids.add(item.gid);
            activeItems.push(item);
          }
        }
      }

      for (const gid of Array.from(trackedGids)) {
        if (!activeGids.has(gid)) {
          trackedGids.delete(gid);
        }
      }

      if (activeItems.length > 0) {
        renderHud(activeItems);
      } else {
        stopPolling();
      }
    } catch (error) {
      consecutivePollErrors += 1;
      console.error(LOG_PREFIX, "aria2.tellActive poll error:", error);
      if (consecutivePollErrors >= MAX_POLL_ERRORS) {
        trackedGids.clear();
        stopPolling();
      }
    } finally {
      pollInFlight = false;
    }
  }

  function startPolling() {
    if (pollTimer === null) {
      pollTimer = window.setInterval(pollActiveDownloads, POLL_INTERVAL_MS);
    }
    pollActiveDownloads();
  }

  function shouldIntercept(download, minSizeMb, eventName) {
    if (!download || handledDownloads.has(download)) {
      return false;
    }
    if (
      download.stopped ||
      download.succeeded ||
      download.canceled ||
      download.error
    ) {
      return false;
    }
    const mostRecent = Services.wm.getMostRecentWindow("navigator:browser");
    if (mostRecent && mostRecent !== window) {
      return false;
    }
    if (!download.source) {
      return false;
    }
    const parsedUrl = parseHttpUrl(download.source.url);
    if (!parsedUrl) {
      return false;
    }

    const totalBytes = download.totalBytes;
    const minBytes = minSizeMb * 1024 * 1024;

    if (minSizeMb === 0) {
      console.log(
        LOG_PREFIX,
        "Size check passed on",
        eventName,
        "(minSizeMb=0 immediate handoff):",
        "totalBytes=" + String(totalBytes),
        "url=" + parsedUrl.href
      );
      return true;
    }

    if (typeof totalBytes !== "number" || totalBytes <= 0) {
      if (!deferredDownloads.has(download)) {
        deferredDownloads.add(download);
        console.log(
          LOG_PREFIX,
          "Size check deferred on",
          eventName + ":",
          "totalBytes=" + String(totalBytes),
          "waiting for onDownloadChanged",
          "(minSizeMb=" + String(minSizeMb) + ")"
        );
      }
      return false;
    }

    if (totalBytes < minBytes) {
      console.log(
        LOG_PREFIX,
        "Size check skipped on",
        eventName + ":",
        "totalBytes=" + String(totalBytes),
        "< minBytes=" + String(minBytes),
        "(minSizeMb=" + String(minSizeMb) + ")"
      );
      handledDownloads.add(download);
      return false;
    }

    console.log(
      LOG_PREFIX,
      "Size check passed on",
      eventName + ":",
      "totalBytes=" + String(totalBytes),
      ">= minBytes=" + String(minBytes),
      "(minSizeMb=" + String(minSizeMb) + ")"
    );
    return true;
  }

  async function handleDownload(download, eventName) {
    const settings = getSettings();
    if (!shouldIntercept(download, settings.minSizeMb, eventName)) {
      return;
    }

    const parsedUrl = parseHttpUrl(download.source.url);
    if (!parsedUrl) {
      return;
    }

    handledDownloads.add(download);

    const options = {
      split: String(settings.connections),
      "max-connection-per-server": String(settings.connections),
      "min-split-size": "1M",
      continue: "true",
      pause: "true",
    };

    const headers = buildHeaders(parsedUrl, download.source);
    if (headers.length > 0) {
      options.header = headers;
    }

    if (download.target && typeof download.target.path === "string") {
      const targetPaths = extractTargetPaths(download.target.path);
      if (targetPaths) {
        options.dir = targetPaths.dir;
        options.out = targetPaths.out;
      }
    }

    const fetchContext = getFetchContext();
    console.log(
      LOG_PREFIX,
      "Calling aria2.addUri via",
      fetchContext.label,
      "at",
      settings.rpcUrl,
      "for",
      parsedUrl.href,
      "connections=" + String(settings.connections),
      "dir=" + String(options.dir || ""),
      "out=" + String(options.out || "")
    );

    let gid = null;
    try {
      gid = await callAria2(settings.rpcUrl, "aria2.addUri", [
        [parsedUrl.href],
        options,
      ]);
    } catch (error) {
      console.error(
        LOG_PREFIX,
        "aria2.addUri failed; leaving Zen download untouched:",
        error
      );
      return;
    }

    if (typeof gid !== "string" || gid.length === 0) {
      console.error(LOG_PREFIX, "aria2.addUri returned invalid GID:", gid);
      return;
    }

    console.log(LOG_PREFIX, "aria2.addUri succeeded; GID=" + gid);

    try {
      await download.cancel();
      console.log(LOG_PREFIX, "Cancelled Zen download for GID=" + gid);
    } catch (error) {
      console.error(LOG_PREFIX, "download.cancel() failed:", error);
    }

    try {
      await download.removePartialData();
      console.log(LOG_PREFIX, "Removed Zen partial data for GID=" + gid);
    } catch (error) {
      console.error(LOG_PREFIX, "download.removePartialData() failed:", error);
    }

    try {
      await callAria2(settings.rpcUrl, "aria2.unpause", [gid]);
      console.log(LOG_PREFIX, "Unpaused aria2 download GID=" + gid);
    } catch (error) {
      console.error(LOG_PREFIX, "aria2.unpause failed for GID=" + gid + ":", error);
    }

    trackedGids.add(gid);
    startPolling();
  }

  function waitForBrowserStartup() {
    if (window.gBrowserInit && window.gBrowserInit.delayedStartupFinished) {
      console.log(LOG_PREFIX, "Browser delayed startup already finished");
      return Promise.resolve();
    }

    console.log(LOG_PREFIX, "Waiting for browser-delayed-startup-finished");
    return new Promise((resolve) => {
      startupObserver = {
        observe(subject, topic) {
          if (topic === "browser-delayed-startup-finished" && subject === window) {
            try {
              Services.obs.removeObserver(
                startupObserver,
                "browser-delayed-startup-finished"
              );
            } catch (_error) {
            }
            startupObserver = null;
            console.log(LOG_PREFIX, "Received browser-delayed-startup-finished");
            resolve();
          }
        },
      };
      Services.obs.addObserver(
        startupObserver,
        "browser-delayed-startup-finished"
      );
    });
  }

  function cleanup() {
    if (cleanedUp) {
      return;
    }
    cleanedUp = true;

    if (startupObserver) {
      try {
        Services.obs.removeObserver(
          startupObserver,
          "browser-delayed-startup-finished"
        );
      } catch (_error) {
      }
      startupObserver = null;
    }

    stopPolling();

    if (downloadList && downloadView) {
      try {
        downloadList.removeView(downloadView);
      } catch (error) {
        console.error(LOG_PREFIX, "removeView failed:", error);
      }
    }

    const hud = document.getElementById(HUD_ID);
    if (hud && hud.parentNode) {
      hud.parentNode.removeChild(hud);
    }

    window.__zenTurboDlLoaded = false;
    console.log(LOG_PREFIX, "Cleaned up mod instance");
  }

  async function init() {
    window.addEventListener("unload", cleanup, { once: true });
    if (typeof window.addUnloadListener === "function") {
      window.addUnloadListener(cleanup);
    }

    await waitForBrowserStartup();
    if (cleanedUp) {
      return;
    }

    ensureHud();

    try {
      downloadList = await Downloads.getList(Downloads.ALL);
      console.log(LOG_PREFIX, "Acquired Downloads.getList(Downloads.ALL)");
    } catch (error) {
      console.error(LOG_PREFIX, "Downloads.getList(Downloads.ALL) failed:", error);
      return;
    }

    downloadView = {
      onDownloadAdded(download) {
        let url = "";
        if (download && download.source) {
          url = download.source.url;
        }
        let bytes = undefined;
        if (download) {
          bytes = download.totalBytes;
        }
        console.log(
          LOG_PREFIX,
          "onDownloadAdded:",
          "url=" + String(url),
          "totalBytes=" + String(bytes)
        );
        handleDownload(download, "onDownloadAdded");
      },
      onDownloadChanged(download) {
        handleDownload(download, "onDownloadChanged");
      },
    };

    try {
      await downloadList.addView(downloadView);
      console.log(LOG_PREFIX, "Registered downloadView on Downloads.ALL");
    } catch (error) {
      console.error(LOG_PREFIX, "downloadList.addView failed:", error);
    }
  }

  init().catch((error) => {
    console.error(LOG_PREFIX, "Unhandled init error:", error);
  });
})();
