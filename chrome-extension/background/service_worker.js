importScripts("../libs/session-store.js");

const NATIVE_HOST_NAME = "com.eye_gaze_ux_analyzer.host";
const STORAGE_KEY = "eyeGazeUxAnalyzerState";
const CONTENT_SCRIPT_FILES = [
  "libs/fixation-detector.js",
  "libs/metrics-engine.js",
  "content/coordinate-mapper.js",
  "content/aoi-detector.js",
  "content/aoi-snapshot-manager.js",
  "content/aoi-matcher.js",
  "content/viewport-exposure-tracker.js",
  "content/overlay.js",
  "content/analyzer.js"
];

let nativePort = null;
let activeStreamTabId = null;
let activeStreamMode = null;
let nativeSampleCount = 0;
let contentSampleCount = 0;
let failedForwardCount = 0;
let stateCache = null;
let pendingLivePatch = null;
let livePatchTimer = null;

function scheduleLivePatch(patch) {
  pendingLivePatch = { ...(pendingLivePatch || {}), ...patch };
  if (livePatchTimer) return;
  livePatchTimer = setTimeout(async () => {
    const next = pendingLivePatch;
    pendingLivePatch = null;
    livePatchTimer = null;
    if (next) await patchState(next);
  }, 500);
}

async function getState() {
  if (stateCache) return stateCache;
  const stored = await chrome.storage.local.get(STORAGE_KEY);
  stateCache = stored[STORAGE_KEY] || {
    connected: false,
    recording: false,
    nativeStatus: "disconnected",
    activeSessionId: null,
    activeTabId: null,
    activeStreamTabId: null,
    activeStreamMode: null,
    lastSample: null,
    sampleCount: 0,
    nativeSampleCount: 0,
    contentSampleCount: 0,
    failedForwardCount: 0,
    lastNativeSampleAt: null,
    lastContentSampleAt: null,
    lastMappedSample: null,
    currentAoiHit: null,
    routingError: null,
    pipelineDebug: null,
    aoiCount: 0,
    cameraState: "off",
    modelState: "unknown",
    runtimeHealth: null,
    calibration: null,
    mapping: null,
    mappingCalibration: null,
    mappingValidation: null,
    launchResult: null,
    metricsSummary: null,
    currentAois: [],
    lastReport: null,
    lastReportSummary: null,
    latestSessionId: null,
    lastError: null
  };
  return stateCache;
}

async function patchState(patch) {
  const state = { ...(await getState()), ...patch, updatedAt: Date.now() };
  stateCache = state;
  await chrome.storage.local.set({ [STORAGE_KEY]: state });
  chrome.runtime.sendMessage({ type: "state_updated", state }).catch(() => {});
  return state;
}

async function getActiveTabId() {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  return tabs[0]?.id || null;
}

async function getActiveTab() {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  return tabs[0] || null;
}

function canInject(tab) {
  return Boolean(tab?.id && /^https?:\/\//i.test(tab.url || ""));
}

async function ensureAnalyzerInActiveTab() {
  const tab = await getActiveTab();
  if (!canInject(tab)) {
    throw new Error("Open a normal http/https website tab before recording. Chrome pages, extension pages, PDFs, and the new tab page cannot be analyzed.");
  }

  try {
    const response = await chrome.tabs.sendMessage(tab.id, { type: "eye_gaze_ping" });
    if (response?.ok) return tab.id;
  } catch (_error) {
    // Content scripts may not exist yet. Inject the analyzer stack on demand.
  }

  await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    files: CONTENT_SCRIPT_FILES
  });
  return tab.id;
}

async function sendToActiveTab(message, options = {}) {
  const tabId = await getActiveTabId();
  if (!tabId) return;
  try {
    if (options.ensureAnalyzer) {
      await ensureAnalyzerInActiveTab();
    }
    await chrome.tabs.sendMessage(tabId, message);
  } catch (error) {
    await patchState({ lastError: `Could not message active tab: ${error.message}` });
    throw error;
  }
}

async function sendToTab(tabId, message) {
  if (!tabId) return null;
  try {
    return await chrome.tabs.sendMessage(tabId, message);
  } catch (error) {
    await patchState({ lastError: `Could not message recording tab: ${error.message}` });
    throw error;
  }
}

function postNative(command, payload = {}) {
  if (!nativePort) {
    throw new Error("Native host is not connected.");
  }
  nativePort.postMessage({ command, ...payload });
}

function activeModeFromState(state) {
  if (activeStreamMode) return activeStreamMode;
  if (state.recording) return "recording";
  if (state.mappingCalibration?.active) return "mapping";
  if (state.mappingValidation?.active) return "validation";
  return null;
}

function activeTabFromState(state) {
  return activeStreamTabId
    || state.activeStreamTabId
    || state.activeTabId
    || state.mappingCalibration?.tabId
    || state.mappingValidation?.tabId
    || null;
}

function resetStreamCounters() {
  nativeSampleCount = 0;
  contentSampleCount = 0;
  failedForwardCount = 0;
}

async function setActiveStream(mode, tabId) {
  activeStreamMode = mode;
  activeStreamTabId = tabId;
  resetStreamCounters();
  await patchState({
    activeStreamMode: mode,
    activeStreamTabId: tabId,
    nativeSampleCount: 0,
    contentSampleCount: 0,
    failedForwardCount: 0,
    lastNativeSampleAt: null,
    lastContentSampleAt: null,
    lastMappedSample: null,
    currentAoiHit: null,
    routingError: null
  });
}

async function clearActiveStream() {
  activeStreamMode = null;
  activeStreamTabId = null;
  await patchState({
    activeStreamMode: null,
    activeStreamTabId: null
  });
}

function buildPipelineDebug(state) {
  const lastNativeAgeMs = state.lastNativeSampleAt ? Date.now() - state.lastNativeSampleAt : null;
  const lastContentAgeMs = state.lastContentSampleAt ? Date.now() - state.lastContentSampleAt : null;
  return {
    native_sample_count: state.nativeSampleCount || 0,
    content_sample_count: state.contentSampleCount || 0,
    failed_forward_count: state.failedForwardCount || 0,
    last_native_sample_at: state.lastNativeSampleAt || null,
    last_content_sample_at: state.lastContentSampleAt || null,
    last_native_age_ms: lastNativeAgeMs,
    last_content_age_ms: lastContentAgeMs,
    face_detected: Boolean(state.lastSample?.face_detected),
    quality: state.lastSample?.quality ?? null,
    x_px: state.lastSample?.x_px ?? null,
    y_px: state.lastSample?.y_px ?? null,
    mapped_sample: state.lastMappedSample || null,
    current_aoi: state.currentAoiHit || null,
    mapping: state.mapping || null,
    routing_error: state.routingError || null,
    native_error: state.lastError || state.runtimeHealth?.error || null
  };
}

async function connectNativeHost() {
  if (nativePort) {
    return patchState({ connected: true, nativeStatus: "connected", lastError: null });
  }

  try {
    nativePort = chrome.runtime.connectNative(NATIVE_HOST_NAME);
  } catch (error) {
    nativePort = null;
    return patchState({
      connected: false,
      nativeStatus: "connection_failed",
      lastError: error.message
    });
  }

  nativePort.onMessage.addListener(async (message) => {
    if (message.type === "gaze_sample") {
      const mode = activeStreamMode;
      const tabId = activeStreamTabId;
      nativeSampleCount += 1;

      const basePatch = {
        lastSample: message,
        nativeSampleCount,
        lastNativeSampleAt: Date.now(),
        activeStreamMode: mode,
        activeStreamTabId: tabId,
        cameraState: "on",
        nativeStatus: mode || (nativePort ? "connected" : "disconnected"),
        routingError: null
      };

      if (mode && tabId) {
        let forwardError = null;
        try {
          await sendToTab(tabId, { type: "eye_gaze_sample", sample: message, streamMode: mode });
        } catch (error) {
          failedForwardCount += 1;
          forwardError = error.message;
        }
        scheduleLivePatch({
          ...basePatch,
          failedForwardCount,
          routingError: forwardError
        });
        return;
      }

      scheduleLivePatch(basePatch);
      return;
    }

    if (message.type === "status") {
      const state = await getState();
      const mode = activeModeFromState(state);
      await patchState({
        connected: true,
        nativeStatus: mode || (message.recording ? "recording" : "connected"),
        cameraState: message.camera_state || (message.recording ? "on" : "off"),
        modelState: message.model_loaded ? "loaded" : "unknown",
        lastSample: message.last_sample || null,
        lastError: message.error || null
      });
      return;
    }

    if (message.type === "runtime_health") {
      await patchState({
        runtimeHealth: message,
        cameraState: message.camera_state || "unknown",
        modelState: message.model_loaded ? "loaded" : (message.model_exists ? "available" : "missing"),
        lastSample: message.last_sample || null,
        lastError: message.error || null
      });
      return;
    }

    if (message.type === "calibration_info" || message.type === "calibration_validation") {
      await patchState({
        calibration: message,
        modelState: message.model_loaded ? "loaded" : (message.model_exists ? "available" : "missing"),
        lastError: message.error || null
      });
      return;
    }

    if (message.type === "calibration_started" || message.type === "tester_started") {
      await patchState({
        launchResult: message,
        nativeStatus: "connected",
        cameraState: "external_app",
        lastError: null
      });
      return;
    }

    if (message.type === "error") {
      await patchState({
        recording: message.code === "runtime_error" ? (await getState()).recording : false,
        nativeStatus: nativePort ? "connected" : "disconnected",
        lastError: message.message || "Native host error"
      });
    }
  });

  nativePort.onDisconnect.addListener(async () => {
    const error = chrome.runtime.lastError?.message || null;
    nativePort = null;
    activeStreamMode = null;
    activeStreamTabId = null;
    await patchState({
      connected: false,
      recording: false,
      nativeStatus: "disconnected",
      activeStreamMode: null,
      activeStreamTabId: null,
      cameraState: "released",
      lastError: error
    });
  });

  await patchState({ connected: true, nativeStatus: "connected", lastError: null });
  postNative("status");
  return getState();
}

async function startRecording(options = {}) {
  const state = await getState();
  if (state.mappingCalibration?.active || state.mappingValidation?.active) {
    throw new Error("Finish or cancel mapping/validation before starting a recording.");
  }
  await connectNativeHost();
  const tabId = await ensureAnalyzerInActiveTab();
  const mappingResponse = await sendToTab(tabId, { type: "eye_gaze_get_mapping" });
  const mapping = mappingResponse?.mapping || null;
  const mappingUsable = Boolean(mapping?.calibrated && !mapping?.stale && ["good", "usable"].includes(mapping?.status));
  if (!options.diagnosticMode && !mappingUsable) {
    throw new Error("Recording blocked: complete a good or usable browser mapping calibration first.");
  }
  const sessionId = crypto.randomUUID();
  try {
    await sendToTab(tabId, { type: "eye_gaze_start_session", sessionId, diagnosticMode: Boolean(options.diagnosticMode) });
    await setActiveStream("recording", tabId);
    await patchState({
      recording: true,
      nativeStatus: "starting_camera",
      activeSessionId: sessionId,
      activeTabId: tabId,
      activeStreamMode: "recording",
      activeStreamTabId: tabId,
      sampleCount: 0,
      metricsSummary: null,
      lastReport: null,
      lastReportSummary: null,
      latestSessionId: null,
      diagnosticMode: Boolean(options.diagnosticMode),
      lastError: null
    });
    postNative("start", { session_id: sessionId });
  } catch (error) {
    await patchState({
      recording: false,
      nativeStatus: nativePort ? "connected" : "disconnected",
      activeSessionId: null,
      activeTabId: null,
      activeStreamMode: null,
      activeStreamTabId: null,
      lastError: error.message
    });
    throw error;
  }
}

async function storeSessionReport(report) {
  if (!report) return null;
  report = EyeGazeSessionStore.sanitizeReport(report);
  const state = await getState();
  report.calibration = state.calibration || report.calibration || null;
  report.mapping = report.mapping || state.mapping || null;
  report.pipeline_debug = state.pipelineDebug || buildPipelineDebug(state);
  report.mapping_validation = state.mappingValidation?.result || report.mapping_validation || null;
  report.aoi_summary = buildAoiSummary(report);
  const snapshots = report.aoi_snapshots || [];
  const latestSnapshot = snapshots.length ? snapshots[snapshots.length - 1] : null;
  const reportSummary = {
    session: report.session || {
      session_id: report.session_id,
      url: report.page_url,
      started_at: report.started_at,
      ended_at: report.ended_at
    },
    mapping: report.mapping || null,
    metrics: report.metrics || null,
    privacy: report.privacy || null,
    aoi_summary: report.aoi_summary || null
  };
  const persisted = await EyeGazeSessionStore.saveReport(report);
  await patchState({
    lastReport: reportSummary,
    lastReportSummary: reportSummary,
    latestSessionId: persisted.session_id,
    metricsSummary: report.metrics || null,
    aoiCount: latestSnapshot?.aois?.length || 0,
    currentAois: (latestSnapshot?.aois || []).map((aoi) => ({
      id: aoi.id,
      label: aoi.label,
      role: aoi.role,
      is_cta: aoi.is_cta
    }))
  });
  return report;
}

function buildAoiSummary(report) {
  const dwell = report.metrics?.dwell_time_ms_by_aoi || {};
  const latestAois = report.aoi_snapshots?.at(-1)?.aois || [];
  const byId = Object.fromEntries(latestAois.map((aoi) => [aoi.id, aoi]));
  const topAoisByDwell = Object.entries(dwell)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([aoiId, dwellMs]) => ({
      aoi_id: aoiId,
      label: byId[aoiId]?.label || aoiId,
      role: byId[aoiId]?.role || null,
      dwell_ms: dwellMs
    }));
  const scanPathLabels = (report.metrics?.scan_path || []).map((item) => item.aoi_label || item.aoi_id || "none");
  const firstScanItem = (report.metrics?.scan_path || []).find((item) => item.aoi_id);
  return {
    top_aois_by_dwell: topAoisByDwell,
    first_viewed_aoi: firstScanItem ? {
      aoi_id: firstScanItem.aoi_id,
      label: firstScanItem.aoi_label || byId[firstScanItem.aoi_id]?.label || firstScanItem.aoi_id,
      start_time: firstScanItem.start_time
    } : null,
    missed_ctas: report.metrics?.missed_ctas || [],
    scan_path_labels: scanPathLabels
  };
}

async function checkRuntimeHealth() {
  await connectNativeHost();
  postNative("runtime_health");
}

async function openCalibration() {
  await connectNativeHost();
  await patchState({ nativeStatus: "opening_calibration", lastError: null });
  postNative("open_calibration");
}

async function openTester() {
  await connectNativeHost();
  await patchState({ nativeStatus: "opening_tester", lastError: null });
  postNative("open_tester");
}

async function finalizeActiveTabSession(reason = "manual_finalize") {
  const state = await getState();
  const tabId = state.activeTabId || await ensureAnalyzerInActiveTab();
  const response = await sendToTab(tabId, {
    type: "eye_gaze_finalize_session",
    reason
  });
  if (response?.report) {
    await storeSessionReport(response.report);
  }
  return response;
}

async function stopRecording() {
  await patchState({ nativeStatus: "stopping" });

  let nativeError = null;
  if (nativePort) {
    try {
      postNative("stop");
    } catch (error) {
      nativeError = error;
    }
  }

  let finalizeResponse = null;
  let finalizeError = null;
  try {
    finalizeResponse = await finalizeActiveTabSession("stop_recording");
  } catch (error) {
    finalizeError = error;
  }

  await patchState({
    recording: false,
    nativeStatus: nativePort ? "connected" : "disconnected",
    cameraState: "released",
    activeSessionId: null,
    activeTabId: null,
    activeStreamMode: null,
    activeStreamTabId: null,
    lastError: nativeError?.message || finalizeError?.message || null
  });
  await clearActiveStream();
  return finalizeResponse;
}

async function startMappingCalibration() {
  const state = await getState();
  if (state.recording) {
    throw new Error("Stop the current recording before calibrating browser mapping.");
  }
  if (state.mappingValidation?.active) {
    throw new Error("Finish mapping validation before calibrating browser mapping.");
  }
  await connectNativeHost();
  const tabId = await ensureAnalyzerInActiveTab();
  const response = await sendToTab(tabId, { type: "eye_gaze_start_mapping_calibration" });
  const sessionId = `mapping_${crypto.randomUUID()}`;
  await setActiveStream("mapping", tabId);
  await patchState({
    mappingCalibration: { active: true, status: "waiting_for_native_sample", tabId, sessionId },
    activeStreamMode: "mapping",
    activeStreamTabId: tabId,
    mapping: response?.mapping || null,
    nativeStatus: "mapping_camera",
    cameraState: "opening",
    lastError: null
  });
  postNative("start", { session_id: sessionId });
}

async function resetMappingCalibration() {
  const state = await getState();
  if ((state.mappingCalibration?.active || state.mappingValidation?.active) && nativePort) {
    try {
      postNative("stop");
    } catch (_error) {
      // Reset should still clear extension/page state even if native stop already happened.
    }
  }
  const tabId = await ensureAnalyzerInActiveTab();
  const response = await sendToTab(tabId, { type: "eye_gaze_reset_mapping" });
  if (state.mappingCalibration?.active || state.mappingValidation?.active) {
    await clearActiveStream();
  }
  await patchState({
    mapping: response?.mapping || null,
    mappingCalibration: null,
    mappingValidation: null,
    activeStreamMode: null,
    activeStreamTabId: null,
    nativeStatus: nativePort ? "connected" : "disconnected",
    cameraState: state.mappingCalibration?.active || state.mappingValidation?.active ? "released" : state.cameraState,
    lastError: null
  });
  return response;
}

async function refreshMappingStatus() {
  const tabId = await ensureAnalyzerInActiveTab();
  const response = await sendToTab(tabId, { type: "eye_gaze_get_mapping" });
  await patchState({ mapping: response?.mapping || null });
  return response;
}

async function startMappingValidation() {
  const state = await getState();
  if (state.recording || state.mappingCalibration?.active) {
    throw new Error("Stop recording or finish page mapping before validating mapping.");
  }
  await connectNativeHost();
  const tabId = await ensureAnalyzerInActiveTab();
  const response = await sendToTab(tabId, { type: "eye_gaze_start_mapping_validation" });
  const sessionId = `validation_${crypto.randomUUID()}`;
  await setActiveStream("validation", tabId);
  await patchState({
    mappingValidation: { active: true, status: "waiting_for_native_sample", tabId, sessionId },
    activeStreamMode: "validation",
    activeStreamTabId: tabId,
    mapping: response?.mapping || state.mapping || null,
    nativeStatus: "validation_camera",
    cameraState: "opening",
    lastError: null
  });
  postNative("start", { session_id: sessionId });
}

async function disconnectNativeHost() {
  const state = await getState();
  let finalizeError = null;
  if (state.recording) {
    try {
      await finalizeActiveTabSession("disconnect_native_host");
    } catch (error) {
      finalizeError = error;
    }
  }

  if (nativePort) {
    try {
      postNative("stop");
      postNative("shutdown");
    } catch (_error) {
      // The port may already be closing; state is updated below either way.
    }
    nativePort.disconnect();
    nativePort = null;
  }
  activeStreamMode = null;
  activeStreamTabId = null;

  return patchState({
    connected: false,
    recording: false,
    nativeStatus: "disconnected",
    cameraState: "released",
    activeSessionId: null,
    activeTabId: null,
    activeStreamMode: null,
    activeStreamTabId: null,
    mappingCalibration: null,
    mappingValidation: null,
    lastError: finalizeError?.message || null
  });
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    try {
      if (message.type === "panel_connect_native") {
        sendResponse({ ok: true, state: await connectNativeHost() });
        return;
      }

      if (message.type === "panel_disconnect_native") {
        sendResponse({ ok: true, state: await disconnectNativeHost() });
        return;
      }

      if (message.type === "panel_command") {
        if (message.command === "start") await startRecording();
        else if (message.command === "start_diagnostic") await startRecording({ diagnosticMode: true });
        else if (message.command === "stop") await stopRecording();
        else if (message.command === "finalize") await finalizeActiveTabSession("manual_finalize");
        else if (message.command === "status") {
          await connectNativeHost();
          postNative("status");
        } else if (message.command === "runtime_health") {
          await checkRuntimeHealth();
        } else if (message.command === "calibration_info") {
          await connectNativeHost();
          postNative("calibration_info");
        } else if (message.command === "validate_calibration") {
          await connectNativeHost();
          postNative("validate_calibration");
        } else if (message.command === "open_calibration") {
          await openCalibration();
        } else if (message.command === "open_tester") {
          await openTester();
        } else if (message.command === "start_mapping_calibration") {
          await startMappingCalibration();
        } else if (message.command === "reset_mapping") {
          await resetMappingCalibration();
        } else if (message.command === "refresh_mapping") {
          await refreshMappingStatus();
        } else if (message.command === "validate_mapping") {
          await startMappingValidation();
        } else if (message.command === "shutdown") {
          await disconnectNativeHost();
        }
        sendResponse({ ok: true, state: await getState() });
        return;
      }

      if (message.type === "panel_overlay_toggle") {
        await sendToActiveTab(
          { type: "eye_gaze_overlay_toggle", key: message.key, enabled: message.enabled },
          { ensureAnalyzer: true }
        );
        sendResponse({ ok: true });
        return;
      }

      if (message.type === "panel_set_goal") {
        await patchState({ taskGoalAoiId: message.aoiId || null });
        await sendToActiveTab({ type: "eye_gaze_set_goal", aoiId: message.aoiId || null });
        sendResponse({ ok: true });
        return;
      }

      if (message.type === "content_stats") {
        await patchState({
          aoiCount: message.aoiCount,
          sampleCount: message.sampleCount,
          currentAois: message.aois || []
        });
        sendResponse({ ok: true });
        return;
      }

      if (message.type === "content_sample_ack") {
        const current = await getState();
        contentSampleCount += 1;
        const nextState = {
          ...current,
          contentSampleCount,
          sampleCount: contentSampleCount,
          lastContentSampleAt: Date.now(),
          lastMappedSample: message.mappedSample || null,
          currentAoiHit: message.aoi || null,
          mapping: message.mapping || current.mapping || null
        };
        scheduleLivePatch({
          contentSampleCount,
          sampleCount: contentSampleCount,
          lastContentSampleAt: nextState.lastContentSampleAt,
          lastMappedSample: nextState.lastMappedSample,
          currentAoiHit: nextState.currentAoiHit,
          mapping: nextState.mapping,
          pipelineDebug: buildPipelineDebug(nextState)
        });
        sendResponse({ ok: true });
        return;
      }

      if (message.type === "get_session_report") {
        const current = await getState();
        const sessionId = message.sessionId || current.latestSessionId;
        sendResponse({ ok: true, report: sessionId ? await EyeGazeSessionStore.getReport(sessionId) : null });
        return;
      }

      if (message.type === "delete_session_data") {
        await EyeGazeSessionStore.deleteAll();
        await chrome.storage.local.remove(STORAGE_KEY);
        stateCache = null;
        sendResponse({ ok: true });
        return;
      }

      if (message.type === "session_report") {
        await storeSessionReport(message.report);
        sendResponse({ ok: true });
        return;
      }

      if (message.type === "session_begin") {
        await EyeGazeSessionStore.beginSession(message.sessionId, message.metadata || {});
        sendResponse({ ok: true });
        return;
      }

      if (message.type === "session_sample_chunk") {
        await EyeGazeSessionStore.appendSampleChunk(message.sessionId, message.kind, message.index, message.items || []);
        sendResponse({ ok: true });
        return;
      }

      if (message.type === "get_session_samples") {
        sendResponse({ ok: true, ...(await EyeGazeSessionStore.getSessionSamples(message.sessionId)) });
        return;
      }

      if (message.type === "mapping_status") {
        const existing = await getState();
        const activeStatuses = new Set(["waiting_for_native_sample", "collecting", "paused_no_samples"]);
        await patchState({
          mapping: message.mapping || null,
          mappingCalibration: {
            ...existing.mappingCalibration,
            tabId: existing.mappingCalibration?.tabId || activeStreamTabId,
            active: activeStatuses.has(message.status),
            status: message.status
          }
        });
        sendResponse({ ok: true });
        return;
      }

      if (message.type === "mapping_calibration_complete") {
        if (nativePort) {
          try {
            postNative("stop");
          } catch (_error) {
            // State is updated below; users can still disconnect if needed.
          }
        }
        await clearActiveStream();
        await patchState({
          mapping: message.mapping || null,
          mappingCalibration: { active: false, status: "complete" },
          activeStreamMode: null,
          activeStreamTabId: null,
          nativeStatus: nativePort ? "connected" : "disconnected",
          cameraState: "released",
          lastError: null
        });
        sendResponse({ ok: true });
        return;
      }

      if (message.type === "mapping_calibration_failed") {
        if (nativePort) {
          try {
            postNative("stop");
          } catch (_error) {
            // State is updated below; users can still disconnect if needed.
          }
        }
        await clearActiveStream();
        await patchState({
          mappingCalibration: { active: false, status: "failed" },
          activeStreamMode: null,
          activeStreamTabId: null,
          nativeStatus: nativePort ? "connected" : "disconnected",
          cameraState: "released",
          lastError: message.reason || "Mapping calibration failed."
        });
        sendResponse({ ok: true });
        return;
      }

      if (message.type === "mapping_validation_status") {
        const existing = await getState();
        const activeStatuses = new Set(["waiting_for_native_sample", "collecting", "paused_no_samples"]);
        await patchState({
          mappingValidation: {
            ...existing.mappingValidation,
            active: activeStatuses.has(message.status),
            status: message.status,
            result: message.result || existing.mappingValidation?.result || null
          }
        });
        sendResponse({ ok: true });
        return;
      }

      if (message.type === "mapping_validation_complete") {
        if (nativePort) {
          try {
            postNative("stop");
          } catch (_error) {
            // State is updated below; users can still disconnect if needed.
          }
        }
        await clearActiveStream();
        await patchState({
          mappingValidation: { active: false, status: message.result?.status || "complete", result: message.result },
          nativeStatus: nativePort ? "connected" : "disconnected",
          cameraState: "released",
          activeStreamMode: null,
          activeStreamTabId: null,
          lastError: null
        });
        sendResponse({ ok: true });
        return;
      }

      if (message.type === "mapping_validation_failed") {
        if (nativePort) {
          try {
            postNative("stop");
          } catch (_error) {
            // State is updated below; users can still disconnect if needed.
          }
        }
        await clearActiveStream();
        await patchState({
          mappingValidation: { active: false, status: "failed", reason: message.reason },
          nativeStatus: nativePort ? "connected" : "disconnected",
          cameraState: "released",
          activeStreamMode: null,
          activeStreamTabId: null,
          lastError: message.reason || "Mapping validation failed."
        });
        sendResponse({ ok: true });
        return;
      }

      if (message.type === "get_state") {
        sendResponse({ ok: true, state: await getState() });
        return;
      }

      sendResponse({ ok: false, error: "Unknown message type." });
    } catch (error) {
      await patchState({ lastError: error.message });
      sendResponse({ ok: false, error: error.message });
    }
  })();
  return true;
});

chrome.runtime.onInstalled.addListener(async () => {
  await EyeGazeSessionStore.markInterruptedSessions().catch(() => {});
  await patchState({
    nativeStatus: "disconnected",
    connected: false,
    recording: false,
    cameraState: "off",
    mappingCalibration: null,
    mappingValidation: null,
    activeStreamMode: null,
    activeStreamTabId: null
  });
  if (chrome.sidePanel?.setPanelBehavior) {
    const DEBUG_SIDE_PANEL = false;
    chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: DEBUG_SIDE_PANEL }).catch(() => {});
  }
});
