const STORAGE_KEY = "eyeGazeUxAnalyzerState";

const el = {
  statusText: document.getElementById("statusText"),
  hostStatus: document.getElementById("hostStatus"),
  cameraStatus: document.getElementById("cameraStatus"),
  modelStatus: document.getElementById("modelStatus"),
  recordingStatus: document.getElementById("recordingStatus"),
  sampleCount: document.getElementById("sampleCount"),
  aoiCount: document.getElementById("aoiCount"),
  faceStatus: document.getElementById("faceStatus"),
  qualityStatus: document.getElementById("qualityStatus"),
  calibrationStatus: document.getElementById("calibrationStatus"),
  mappingStatus: document.getElementById("mappingStatus"),
  mappingOffset: document.getElementById("mappingOffset"),
  mappingDpr: document.getElementById("mappingDpr"),
  mappingViewport: document.getElementById("mappingViewport"),
  mappingValidationStatus: document.getElementById("mappingValidationStatus"),
  debugStream: document.getElementById("debugStream"),
  debugNativeSamples: document.getElementById("debugNativeSamples"),
  debugContentSamples: document.getElementById("debugContentSamples"),
  debugNativeAge: document.getElementById("debugNativeAge"),
  debugContentAge: document.getElementById("debugContentAge"),
  debugScreenPoint: document.getElementById("debugScreenPoint"),
  debugViewportPoint: document.getElementById("debugViewportPoint"),
  debugDocumentPoint: document.getElementById("debugDocumentPoint"),
  debugInViewport: document.getElementById("debugInViewport"),
  debugAoiHit: document.getElementById("debugAoiHit"),
  debugForwardFails: document.getElementById("debugForwardFails"),
  debugRoutingError: document.getElementById("debugRoutingError"),
  debugNativeError: document.getElementById("debugNativeError"),
  goalAoiSelect: document.getElementById("goalAoiSelect"),
  metricsOutput: document.getElementById("metricsOutput")
};

async function send(message) {
  return chrome.runtime.sendMessage(message);
}

async function getState() {
  const response = await send({ type: "get_state" });
  return response.state || {};
}

function formatAge(timestamp) {
  if (!timestamp) return "unknown";
  const ageMs = Math.max(0, Date.now() - timestamp);
  return ageMs < 1000 ? `${ageMs}ms` : `${(ageMs / 1000).toFixed(1)}s`;
}

function formatPoint(x, y) {
  if (x == null || y == null) return "unknown";
  return `${Number(x).toFixed(1)}, ${Number(y).toFixed(1)}`;
}

function render(state) {
  el.statusText.textContent = state.lastError || state.nativeStatus || "disconnected";
  el.hostStatus.textContent = state.nativeStatus || "disconnected";
  el.cameraStatus.textContent = state.cameraState || state.runtimeHealth?.camera_state || "off";
  el.modelStatus.textContent = state.modelState || "unknown";
  el.recordingStatus.textContent = String(Boolean(state.recording));
  el.sampleCount.textContent = String(state.sampleCount || 0);
  el.aoiCount.textContent = String(state.aoiCount || 0);
  el.faceStatus.textContent = String(state.lastSample?.face_detected ?? "unknown");
  el.qualityStatus.textContent = state.lastSample?.quality == null ? "unknown" : Number(state.lastSample.quality).toFixed(2);
  el.calibrationStatus.textContent = state.calibration?.status || state.calibration?.calibration_status || "unknown";
  const mapping = state.mapping || {};
  const mappingState = state.mappingCalibration?.active ? state.mappingCalibration.status : (mapping.calibrated ? "calibrated" : "not calibrated");
  el.mappingStatus.textContent = mappingState || "unknown";
  el.mappingOffset.textContent = `${Number(mapping.offsetX || 0).toFixed(1)}, ${Number(mapping.offsetY || 0).toFixed(1)}`;
  el.mappingDpr.textContent = mapping.devicePixelRatio ? String(mapping.devicePixelRatio) : "unknown";
  el.mappingViewport.textContent = mapping.viewportWidth && mapping.viewportHeight
    ? `${mapping.viewportWidth}x${mapping.viewportHeight}`
    : "unknown";
  el.mappingValidationStatus.textContent = state.mappingValidation?.status
    || state.mappingValidation?.result?.status
    || "unknown";
  const mapped = state.lastMappedSample || {};
  const aoi = state.currentAoiHit;
  el.debugStream.textContent = state.activeStreamMode || "idle";
  el.debugNativeSamples.textContent = String(state.nativeSampleCount || 0);
  el.debugContentSamples.textContent = String(state.contentSampleCount || 0);
  el.debugNativeAge.textContent = formatAge(state.lastNativeSampleAt);
  el.debugContentAge.textContent = formatAge(state.lastContentSampleAt);
  el.debugScreenPoint.textContent = formatPoint(state.lastSample?.x_px, state.lastSample?.y_px);
  el.debugViewportPoint.textContent = formatPoint(mapped.viewport_x, mapped.viewport_y);
  el.debugDocumentPoint.textContent = formatPoint(mapped.document_x, mapped.document_y);
  el.debugInViewport.textContent = String(mapped.in_viewport ?? "unknown");
  el.debugAoiHit.textContent = aoi ? `${aoi.label || aoi.id} (${aoi.role || "aoi"})` : "none";
  el.debugForwardFails.textContent = String(state.failedForwardCount || 0);
  el.debugRoutingError.textContent = state.routingError || "none";
  el.debugNativeError.textContent = state.runtimeHealth?.error || state.lastError || "none";
  el.metricsOutput.textContent = JSON.stringify(state.metricsSummary || {}, null, 2);

  const currentValue = el.goalAoiSelect.value || state.taskGoalAoiId || "";
  const aois = state.currentAois || [];
  el.goalAoiSelect.innerHTML = '<option value="">No goal selected</option>';
  aois
    .filter((aoi) => aoi.is_cta || ["button", "a", "link"].includes(aoi.role))
    .forEach((aoi) => {
      const option = document.createElement("option");
      option.value = aoi.id;
      option.textContent = `${aoi.is_cta ? "CTA" : "AOI"}: ${aoi.label || aoi.role}`;
      el.goalAoiSelect.append(option);
    });
  el.goalAoiSelect.value = currentValue;
}

async function refresh() {
  render(await getState());
}

async function command(commandName) {
  try {
    const response = await send({ type: "panel_command", command: commandName });
    if (!response.ok) throw new Error(response.error);
    await refresh();
  } catch (error) {
    el.statusText.textContent = error.message;
  }
}

function download(filename, content, type) {
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  URL.revokeObjectURL(url);
}

function toCsv(rows) {
  if (!rows?.length) return "";
  const headers = Object.keys(rows[0]);
  const escape = (value) => {
    const normalized = value && typeof value === "object" ? JSON.stringify(value) : String(value ?? "");
    return `"${normalized.replace(/"/g, '""')}"`;
  };
  return [headers.join(","), ...rows.map((row) => headers.map((key) => escape(row[key])).join(","))].join("\n");
}

document.getElementById("connectBtn").addEventListener("click", async () => {
  const response = await send({ type: "panel_connect_native" });
  if (!response.ok) throw new Error(response.error);
  await refresh();
});
document.getElementById("disconnectBtn").addEventListener("click", async () => {
  const response = await send({ type: "panel_disconnect_native" });
  if (!response.ok) throw new Error(response.error);
  await refresh();
});
document.getElementById("runtimeBtn").addEventListener("click", () => command("runtime_health"));
document.getElementById("calibrationBtn").addEventListener("click", () => command("open_calibration"));
document.getElementById("testerBtn").addEventListener("click", () => command("open_tester"));
document.getElementById("calibrationInfoBtn").addEventListener("click", () => command("calibration_info"));
document.getElementById("startBtn").addEventListener("click", () => command("start"));
document.getElementById("stopBtn").addEventListener("click", () => command("stop"));
document.getElementById("analyzeBtn").addEventListener("click", () => command("finalize"));
document.getElementById("mappingBtn").addEventListener("click", () => command("start_mapping_calibration"));
document.getElementById("mappingValidateBtn").addEventListener("click", () => command("validate_mapping"));
document.getElementById("mappingRefreshBtn").addEventListener("click", () => command("refresh_mapping"));
document.getElementById("mappingResetBtn").addEventListener("click", () => command("reset_mapping"));

document.querySelectorAll("[data-overlay]").forEach((input) => {
  input.addEventListener("change", () => {
    send({
      type: "panel_overlay_toggle",
      key: input.dataset.overlay,
      enabled: input.checked
    });
  });
});

el.goalAoiSelect.addEventListener("change", () => {
  send({ type: "panel_set_goal", aoiId: el.goalAoiSelect.value || null });
});

document.getElementById("exportJsonBtn").addEventListener("click", async () => {
  const response = await send({ type: "get_session_report" });
  if (!response.ok || !response.report) throw new Error("No persisted full report is available.");
  download(`eye-gaze-session-${Date.now()}.json`, JSON.stringify(response.report, null, 2), "application/json");
});

document.getElementById("exportSummaryBtn").addEventListener("click", async () => {
  const state = await getState();
  if (!state.lastReportSummary) throw new Error("No session summary is available.");
  download(`eye-gaze-summary-${Date.now()}.json`, JSON.stringify(state.lastReportSummary, null, 2), "application/json");
});

document.getElementById("exportCsvBtn").addEventListener("click", async () => {
  const response = await send({ type: "get_session_report" });
  const csv = response.report ? toCsv(response.report.samples || response.report.viewport_samples || []) : "";
  download(`eye-gaze-viewport-samples-${Date.now()}.csv`, csv, "text/csv");
});

document.getElementById("exportFixationsCsvBtn").addEventListener("click", async () => {
  const response = await send({ type: "get_session_report" });
  const csv = response.report ? toCsv(response.report.fixations || []) : "";
  download(`eye-gaze-fixations-${Date.now()}.csv`, csv, "text/csv");
});

document.getElementById("deleteDataBtn").addEventListener("click", async () => {
  await send({ type: "delete_session_data" });
  await refresh();
});

chrome.runtime.onMessage.addListener((message) => {
  if (message.type === "state_updated") render(message.state);
});

refresh();
