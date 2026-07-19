(function () {
  if (window.__eyeGazeUxAnalyzerLoaded) return;
  window.__eyeGazeUxAnalyzerLoaded = true;

  const SNAPSHOT_DEBOUNCE_MS = 300;
  const MIN_MAPPING_SAMPLES = 20;
  const MIN_QUALITY = 0.35;
  const SCROLL_SETTLE_MS = 200;

  const snapshotManager = window.EyeGazeAoiSnapshotManager.createManager();
  const exposureTracker = window.EyeGazeViewportExposureTracker.createTracker({ intervalMs: 500 });
  let sampleFlushQueue = Promise.resolve();

  const state = {
    recording: false,
    sessionId: null,
    startedAt: null,
    rawSamples: [],
    samples: [],
    aoiHits: [],
    events: [],
    fixations: [],
    mappingCalibration: null,
    mappingValidation: null,
    taskGoalAoiId: null,
    lastStatsAt: 0,
    snapshotTimer: null,
    lastHref: location.href,
    scrollState: "stable",
    scrollTimer: null,
    lastMappedSampleAt: 0,
    diagnosticMode: false,
    totalRawSamples: 0,
    totalMappedSamples: 0,
    rawChunkIndex: 0,
    sampleChunkIndex: 0
  };

  function now() {
    return Date.now();
  }

  function routeKey() {
    return `${location.origin}${location.pathname}${location.search}`;
  }

  function sendRuntime(message) {
    chrome.runtime.sendMessage(message).catch(() => {});
  }

  function requestRuntime(message) {
    return chrome.runtime.sendMessage(message);
  }

  function latestSnapshot() {
    return snapshotManager.latest() || createSnapshot("implicit", { force: true });
  }

  function createSnapshot(reason, options = {}) {
    const snapshot = snapshotManager.createSnapshot(reason, options);
    window.EyeGazeOverlay.updateAOIs(snapshot.aois || []);
    publishStats();
    return snapshot;
  }

  function scheduleSnapshot(reason) {
    if (!state.recording) return;
    window.clearTimeout(state.snapshotTimer);
    state.snapshotTimer = window.setTimeout(() => {
      createSnapshot(reason);
      exposureTracker.record();
    }, SNAPSHOT_DEBOUNCE_MS);
  }

  function logEvent(type, extra = {}) {
    if (!state.recording) return;
    if (state.events.length >= 5000) return;
    state.events.push({
      type,
      timestamp: now(),
      url: location.href,
      route_key: routeKey(),
      scroll_x: window.scrollX,
      scroll_y: window.scrollY,
      ...extra
    });
  }

  function publishStats() {
    const timestamp = now();
    if (timestamp - state.lastStatsAt < 500) return;
    state.lastStatsAt = timestamp;
    const snapshot = snapshotManager.latest();
    sendRuntime({
      type: "content_stats",
      sampleCount: state.totalMappedSamples,
      aoiCount: snapshot?.aois?.length || 0,
      aois: (snapshot?.aois || []).map((aoi) => ({
        id: aoi.id,
        label: aoi.label,
        role: aoi.role,
        is_cta: aoi.is_cta
      }))
    });
    updateFloatingOverlay();
  }

  function publishMappingStatus(status, mapping = null) {
    sendRuntime({
      type: "mapping_status",
      status,
      mapping: mapping || window.EyeGazeCoordinateMapper.getMappingMetadata()
    });
    updateFloatingOverlay();
  }

  function publishValidationStatus(status, result = null) {
    sendRuntime({
      type: "mapping_validation_status",
      status,
      result
    });
  }

  function publishSampleAck(nativeSample, mappedSample = null, aoi = null) {
    sendRuntime({
      type: "content_sample_ack",
      sampleTimestamp: nativeSample.timestamp,
      mappedSample,
      aoi,
      mapping: window.EyeGazeCoordinateMapper.getMappingMetadata()
    });
  }

  function ensureMappingOverlay() {
    let root = document.getElementById("eye-gaze-mapping-calibration");
    if (root) return root;

    root = document.createElement("div");
    root.id = "eye-gaze-mapping-calibration";
    root.style.position = "fixed";
    root.style.inset = "0";
    root.style.zIndex = "2147483647";
    root.style.pointerEvents = "none";
    root.style.background = "rgba(0,0,0,0.18)";
    root.innerHTML = `
      <div data-role="label" style="position:fixed;left:50%;top:24px;transform:translateX(-50%);padding:10px 14px;border-radius:8px;background:#111827;color:white;font:600 14px system-ui,sans-serif;box-shadow:0 8px 30px rgba(0,0,0,.28);"></div>
      <div data-role="target" style="position:fixed;width:34px;height:34px;margin:-17px 0 0 -17px;border-radius:999px;background:#ef4444;border:3px solid white;box-shadow:0 0 0 10px rgba(239,68,68,.22),0 8px 30px rgba(0,0,0,.35);"></div>
    `;
    document.documentElement.append(root);
    return root;
  }

  function removeMappingOverlay() {
    document.getElementById("eye-gaze-mapping-calibration")?.remove();
  }

  function updateMappingOverlay() {
    const calibration = state.mappingCalibration || state.mappingValidation;
    if (!calibration?.active) return;
    const root = ensureMappingOverlay();
    const target = calibration.targets[calibration.index];
    const label = root.querySelector("[data-role='label']");
    const dot = root.querySelector("[data-role='target']");
    const prefix = state.mappingCalibration?.active ? "Mapping" : "Validation";
    label.textContent = calibration.cameraReady
      ? `${prefix} ${calibration.index + 1}/${calibration.targets.length}: look at ${target.label} (${calibration.targetSamples.length}/${calibration.minSamplesPerTarget})`
      : `Waiting for camera samples... ${Math.floor((now() - calibration.startedAt) / 1000)}s`;
    dot.style.left = `${target.x}px`;
    dot.style.top = `${target.y}px`;
  }

  function validNativeSample(sample) {
    return sample?.face_detected
      && sample.x_px !== null
      && sample.y_px !== null
      && Number(sample.quality || 0) >= MIN_QUALITY;
  }

  function nativeToScreenSample(sample) {
    return {
      screen_x: Number(sample.screen_x ?? sample.x_px),
      screen_y: Number(sample.screen_y ?? sample.y_px),
      quality: Number(sample.quality || 0)
    };
  }

  function startMappingCalibration() {
    state.mappingCalibration = {
      active: true,
      index: 0,
      targets: window.EyeGazeCoordinateMapper.getMappingTargets(),
      points: [],
      targetSamples: [],
      startedAt: now(),
      targetStartedAt: now(),
      settleMs: 600,
      minSamplesPerTarget: MIN_MAPPING_SAMPLES,
      minFallbackSamples: MIN_MAPPING_SAMPLES,
      maxTargetMs: 9000,
      cameraReady: false,
      targetTimer: null,
      lastSampleTimestamp: 0,
      retryCount: 0
    };
    updateMappingOverlay();
    publishMappingStatus("waiting_for_native_sample");
  }

  function clearWorkflow(workflow) {
    if (!workflow) return;
    window.clearTimeout(workflow.targetTimer);
  }

  function scheduleMappingTargetTimeout() {
    const calibration = state.mappingCalibration;
    if (!calibration?.active) return;
    window.clearTimeout(calibration.targetTimer);
    calibration.targetTimer = window.setTimeout(() => {
      if (!state.mappingCalibration?.active) return;
      if (calibration.targetSamples.length >= calibration.minFallbackSamples) completeMappingTarget();
      else failMappingCalibration(`Not enough stable samples for ${calibration.targets[calibration.index].label}. Please retry calibration.`);
      updateMappingOverlay();
    }, calibration.maxTargetMs);
  }

  function completeMappingTarget() {
    const calibration = state.mappingCalibration;
    if (!calibration?.active || !calibration.targetSamples.length) return;
    const target = calibration.targets[calibration.index];
    try {
      calibration.points.push(window.EyeGazeCoordinateMapper.buildCalibrationPoint(target, calibration.targetSamples));
    } catch (error) {
      failMappingCalibration(error.message);
      return;
    }
    calibration.index += 1;
    calibration.targetSamples = [];
    calibration.targetStartedAt = now();

    if (calibration.index >= calibration.targets.length) {
      completeMappingCalibration();
      return;
    }
    updateMappingOverlay();
    scheduleMappingTargetTimeout();
  }

  function completeMappingCalibration() {
    const calibration = state.mappingCalibration;
    clearWorkflow(calibration);
    let mapping = null;
    try {
      mapping = window.EyeGazeCoordinateMapper.setAffineMapping(calibration.points);
    } catch (error) {
      if (error.mapping?.quality?.errors?.length && calibration.retryCount < 2) {
        const errors = error.mapping.quality.errors;
        const worstIndex = errors.indexOf(Math.max(...errors));
        const worstPoint = calibration.points[worstIndex];
        calibration.points.splice(worstIndex, 1);
        calibration.targets = [{
          id: worstPoint.target_id,
          label: `${worstPoint.label} (retry)`,
          x: worstPoint.viewport_x,
          y: worstPoint.viewport_y,
          viewport_x: worstPoint.viewport_x,
          viewport_y: worstPoint.viewport_y
        }];
        calibration.index = 0;
        calibration.targetSamples = [];
        calibration.targetStartedAt = now();
        calibration.targetTimer = null;
        calibration.retryCount += 1;
        updateMappingOverlay();
        publishMappingStatus("collecting");
        scheduleMappingTargetTimeout();
        return;
      }
      failMappingCalibration(error.message);
      return;
    }
    state.mappingCalibration = null;
    removeMappingOverlay();
    createSnapshot("mapping_calibration_complete", { force: true });
    publishMappingStatus("complete", mapping);
    sendRuntime({ type: "mapping_calibration_complete", mapping });
  }

  function failMappingCalibration(reason) {
    clearWorkflow(state.mappingCalibration);
    state.mappingCalibration = null;
    removeMappingOverlay();
    publishMappingStatus("failed");
    sendRuntime({ type: "mapping_calibration_failed", reason });
  }

  function handleMappingCalibrationSample(sample) {
    const calibration = state.mappingCalibration;
    if (!calibration?.active) return;
    const sampleTime = Number(sample.timestamp || now());
    if (sampleTime <= calibration.lastSampleTimestamp) return;
    calibration.lastSampleTimestamp = sampleTime;
    calibration.cameraReady = true;
    if (!calibration.targetTimer) scheduleMappingTargetTimeout();
    if (now() - calibration.targetStartedAt < calibration.settleMs || !validNativeSample(sample)) {
      updateMappingOverlay();
      return;
    }
    calibration.targetSamples.push(nativeToScreenSample(sample));
    updateMappingOverlay();
    if (calibration.targetSamples.length >= calibration.minSamplesPerTarget) completeMappingTarget();
  }

  function resetMappingCalibration() {
    clearWorkflow(state.mappingCalibration);
    clearWorkflow(state.mappingValidation);
    state.mappingCalibration = null;
    state.mappingValidation = null;
    removeMappingOverlay();
    const mapping = window.EyeGazeCoordinateMapper.clearOffset();
    publishMappingStatus("reset", mapping);
    publishValidationStatus("reset");
    return mapping;
  }

  function validationTargets() {
    const y = Math.round(window.innerHeight * 0.52);
    return [
      { label: "Center", x: window.innerWidth / 2, y },
      { label: "Left", x: Math.max(90, Math.round(window.innerWidth * 0.22)), y },
      { label: "Right", x: Math.min(window.innerWidth - 90, Math.round(window.innerWidth * 0.78)), y }
    ];
  }

  function startMappingValidation() {
    state.mappingValidation = {
      active: true,
      index: 0,
      targets: validationTargets(),
      samples: [],
      targetSamples: [],
      startedAt: now(),
      targetStartedAt: now(),
      settleMs: 450,
      minSamplesPerTarget: 8,
      minFallbackSamples: 3,
      maxTargetMs: 4500,
      cameraReady: false,
      targetTimer: null,
      lastSampleTimestamp: 0,
      totalSamplesSeen: 0,
      faceDetectedSamples: 0,
      inViewportSamples: 0
    };
    updateMappingOverlay();
    publishValidationStatus("waiting_for_native_sample");
  }

  function completeValidationTarget() {
    const validation = state.mappingValidation;
    if (!validation?.active || !validation.targetSamples.length) return;
    const target = validation.targets[validation.index];
    const meanError = validation.targetSamples.reduce((sum, item) => sum + item.error, 0) / validation.targetSamples.length;
    const maxError = validation.targetSamples.reduce((max, item) => Math.max(max, item.error), 0);
    validation.samples.push({ target, meanError, maxError, sampleCount: validation.targetSamples.length });
    validation.index += 1;
    validation.targetSamples = [];
    validation.targetStartedAt = now();
    if (validation.index >= validation.targets.length) {
      completeMappingValidation();
    } else {
      updateMappingOverlay();
    }
  }

  function completeMappingValidation() {
    const validation = state.mappingValidation;
    clearWorkflow(validation);
    const targetCount = validation.samples.length || 1;
    const meanErrorPx = validation.samples.reduce((sum, item) => sum + item.meanError, 0) / targetCount;
    const maxErrorPx = validation.samples.reduce((max, item) => Math.max(max, item.maxError), 0);
    const total = validation.totalSamplesSeen || 1;
    const faceDetectedRate = validation.faceDetectedSamples / total;
    const inViewportRate = validation.inViewportSamples / total;
    let status = "poor";
    if (faceDetectedRate >= 0.5 && meanErrorPx <= 80) status = "good";
    else if (faceDetectedRate >= 0.5 && meanErrorPx <= 150) status = "usable";
    const result = {
      status,
      meanErrorPx,
      maxErrorPx,
      inViewportRate,
      faceDetectedRate,
      targets: validation.samples,
      mapping: window.EyeGazeCoordinateMapper.getMappingMetadata()
    };
    state.mappingValidation = null;
    removeMappingOverlay();
    publishValidationStatus(status, result);
    sendRuntime({ type: "mapping_validation_complete", result });
  }

  function handleMappingValidationSample(nativeSample, mappedSample) {
    const validation = state.mappingValidation;
    if (!validation?.active) return;
    const sampleTime = Number(nativeSample.timestamp || now());
    if (sampleTime <= validation.lastSampleTimestamp) return;
    validation.lastSampleTimestamp = sampleTime;
    validation.totalSamplesSeen += 1;
    if (nativeSample.face_detected) validation.faceDetectedSamples += 1;
    if (mappedSample?.in_viewport) validation.inViewportSamples += 1;
    validation.cameraReady = true;
    if (now() - validation.targetStartedAt < validation.settleMs || !mappedSample?.in_viewport) {
      updateMappingOverlay();
      return;
    }
    const target = validation.targets[validation.index];
    const dx = target.x - mappedSample.viewport_x;
    const dy = target.y - mappedSample.viewport_y;
    validation.targetSamples.push({ error: Math.sqrt(dx * dx + dy * dy) });
    updateMappingOverlay();
    if (validation.targetSamples.length >= validation.minSamplesPerTarget) completeValidationTarget();
  }

  function handleGazeSample(nativeSample) {
    if (state.mappingCalibration?.active) handleMappingCalibrationSample(nativeSample);

    let mappedSample = null;
    let aoiHit = null;
    if (validNativeSample(nativeSample)) {
      const snapshot = latestSnapshot();
      const sampleTime = Number(nativeSample.timestamp || now());
      const sampleGapMs = state.lastMappedSampleAt ? sampleTime - state.lastMappedSampleAt : 0;
      state.lastMappedSampleAt = sampleTime;
      mappedSample = window.EyeGazeCoordinateMapper.mapGazeSample(nativeSample, {
        aoiSnapshotId: snapshot.id,
        scrollState: state.scrollState,
        sampleGapMs,
        minQuality: MIN_QUALITY
      });
      mappedSample.attribution_radius_px = Number(window.EyeGazeCoordinateMapper.getMappingMetadata().median_error_px || 0);
      if (mappedSample.analysis_eligible && !state.diagnosticMode) {
        aoiHit = window.EyeGazeAoiMatcher.matchSampleToSnapshot(mappedSample, snapshot);
      }
      mappedSample.aoi_id = aoiHit?.aoi_id || null;
      mappedSample.aoi_label = aoiHit?.label || null;
      mappedSample.primary_aoi_id = aoiHit?.primary_aoi_id || null;
      mappedSample.primary_aoi_label = aoiHit?.primary_aoi_label || null;
      mappedSample.aoi_path = aoiHit?.aoi_path || [];
      mappedSample.attribution_status = aoiHit?.attribution_status || (mappedSample.analysis_eligible ? "none" : "ineligible");
      mappedSample.candidate_aoi_ids = aoiHit?.candidate_aoi_ids || [];
    }

    if (state.mappingValidation?.active) handleMappingValidationSample(nativeSample, mappedSample);

    publishSampleAck(nativeSample, mappedSample, aoiHit ? {
      id: aoiHit.aoi_id,
      label: aoiHit.label,
      role: aoiHit.role,
      is_cta: aoiHit.is_cta
    } : null);

    if (!state.recording) return;
    state.rawSamples.push(nativeSample);
    state.totalRawSamples += 1;
    if (!mappedSample) {
      flushSampleBuffers();
      publishStats();
      return;
    }
    state.samples.push(mappedSample);
    state.totalMappedSamples += 1;
    window.EyeGazeOverlay.updateSample(mappedSample);
    flushSampleBuffers();
    publishStats();
  }

  function flushSampleBuffers(force = false) {
    const messages = [];
    if (state.rawSamples.length >= 250 || (force && state.rawSamples.length)) {
      const items = state.rawSamples.splice(0, state.rawSamples.length);
      messages.push({
        type: "session_sample_chunk", sessionId: state.sessionId,
        kind: "raw", index: state.rawChunkIndex++, items
      });
    }
    if (state.samples.length >= 250 || (force && state.samples.length)) {
      const items = state.samples.splice(0, state.samples.length);
      messages.push({
        type: "session_sample_chunk", sessionId: state.sessionId,
        kind: "samples", index: state.sampleChunkIndex++, items
      });
    }
    if (messages.length) {
      sampleFlushQueue = sampleFlushQueue.then(() => Promise.all(messages.map((message) => requestRuntime(message))));
    }
    return sampleFlushQueue;
  }

  function ensureFloatingOverlay() {
    let host = document.getElementById("eye-gaze-floating-controls");
    if (host) return host;
    host = document.createElement("div");
    host.id = "eye-gaze-floating-controls";
    host.style.position = "fixed";
    host.style.top = "12px";
    host.style.right = "12px";
    host.style.zIndex = "2147483647";
    host.style.pointerEvents = "auto";
    const shadow = host.attachShadow({ mode: "open" });
    shadow.innerHTML = `
      <style>
        :host { all: initial; }
        .box { min-width: 190px; border: 1px solid #cbd5e1; border-radius: 8px; background: rgba(255,255,255,.96); color: #0f172a; font: 12px system-ui, sans-serif; box-shadow: 0 8px 30px rgba(0,0,0,.18); overflow: hidden; }
        .row { display: flex; justify-content: space-between; gap: 12px; padding: 6px 8px; border-bottom: 1px solid #e2e8f0; }
        .warn { color: #b45309; font-weight: 700; }
        .actions { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; padding: 8px; }
        button { border: 1px solid #cbd5e1; border-radius: 6px; background: #fff; color: #0f172a; padding: 6px; cursor: pointer; font: inherit; }
        button:hover { background: #f1f5f9; }
      </style>
      <div class="box">
        <div class="row"><span>Recording</span><strong data-recording>false</strong></div>
        <div class="row"><span>Samples</span><strong data-samples>0</strong></div>
        <div class="row"><span>Mapping</span><strong data-mapping>unknown</strong></div>
        <div class="row warn" data-stale hidden>Mapping stale</div>
        <div class="actions">
          <button data-stop>Stop</button>
          <button data-export>Export</button>
        </div>
      </div>
    `;
    shadow.querySelector("[data-stop]").addEventListener("click", () => {
      sendRuntime({ type: "panel_command", command: "stop" });
    });
    shadow.querySelector("[data-export]").addEventListener("click", async () => {
      const report = await finalizeSession("floating_export");
      if (report) {
        const persisted = await requestRuntime({ type: "get_session_report", sessionId: report.session?.session_id || report.session_id });
        if (persisted?.report) downloadJson(persisted.report);
      }
    });
    document.documentElement.append(host);
    return host;
  }

  function updateFloatingOverlay() {
    const host = ensureFloatingOverlay();
    const shadow = host.shadowRoot;
    const mapping = window.EyeGazeCoordinateMapper.getMappingMetadata();
    shadow.querySelector("[data-recording]").textContent = String(Boolean(state.recording));
    shadow.querySelector("[data-samples]").textContent = String(state.totalMappedSamples);
    shadow.querySelector("[data-mapping]").textContent = mapping.stale ? "stale" : mapping.status;
    shadow.querySelector("[data-stale]").hidden = !mapping.stale;
    host.style.display = state.recording || mapping.stale ? "block" : "none";
  }

  function downloadJson(report) {
    const blob = new Blob([JSON.stringify(report, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `eye-gaze-session-${Date.now()}.json`;
    anchor.click();
    URL.revokeObjectURL(url);
  }

  function startSession(sessionId, options = {}) {
    state.recording = true;
    state.sessionId = sessionId;
    state.startedAt = now();
    state.rawSamples = [];
    state.samples = [];
    state.aoiHits = [];
    state.events = [];
    state.fixations = [];
    state.scrollState = "stable";
    state.lastMappedSampleAt = 0;
    state.diagnosticMode = Boolean(options.diagnosticMode);
    state.totalRawSamples = 0;
    state.totalMappedSamples = 0;
    state.rawChunkIndex = 0;
    state.sampleChunkIndex = 0;
    sampleFlushQueue = Promise.resolve();
    snapshotManager.reset();
    exposureTracker.reset();
    createSnapshot("session_start", { force: true });
    exposureTracker.start();
    logEvent("session_start");
    sampleFlushQueue = requestRuntime({
      type: "session_begin",
      sessionId,
      metadata: { started_at: state.startedAt, page_url: location.href, diagnostic_mode: state.diagnosticMode }
    });
    updateFloatingOverlay();
  }

  function latestItem(items) {
    return items.length ? items[items.length - 1] : null;
  }

  function summarizeReport(report) {
    return {
      session: report.session,
      mapping: report.mapping,
      metrics: report.metrics,
      privacy: report.privacy
    };
  }

  async function finalizeSession(reason) {
    if (!state.recording && !state.totalRawSamples && !state.totalMappedSamples) return null;
    if (state.recording) logEvent("session_stop");
    exposureTracker.record();
    exposureTracker.stop();
    createSnapshot(reason || "manual_finalize", { force: true });
    const snapshots = snapshotManager.getSnapshots();
    await flushSampleBuffers(true);
    const persistedSamples = await requestRuntime({ type: "get_session_samples", sessionId: state.sessionId });
    const allSamples = persistedSamples.samples || [];
    const allRawSamples = persistedSamples.raw_gaze_samples || [];
    const analysisSamples = state.diagnosticMode ? [] : allSamples.filter((sample) => sample.analysis_eligible);
    state.fixations = window.EyeGazeFixationDetector.detectFixations(analysisSamples, latestSnapshot().aois || [], {
      matcher: window.EyeGazeAoiMatcher,
      snapshots,
      maxRadiusPx: 30 + Number(window.EyeGazeCoordinateMapper.getMappingMetadata().median_error_px || 30)
    });
    window.EyeGazeOverlay.updateFixations(state.fixations);

    const endedAt = now();
    const lastRawSample = latestItem(allRawSamples);
    const counts = {
      raw_samples: allRawSamples.length,
      model_valid_samples: allSamples.filter((sample) => sample.model_valid).length,
      mapping_valid_samples: allSamples.filter((sample) => sample.mapping_valid).length,
      in_viewport_samples: allSamples.filter((sample) => sample.in_viewport).length,
      analysis_eligible_samples: analysisSamples.length,
      aoi_matched_samples: allSamples.filter((sample) => sample.primary_aoi_id && sample.attribution_status === "confident").length,
      scroll_excluded_samples: allSamples.filter((sample) => sample.invalid_reasons?.some((reason) => reason.startsWith("scroll_"))).length,
      dropped_samples: Math.max(0, allRawSamples.length - allSamples.length)
    };
    const report = {
      report_schema_version: 2,
      session: {
        session_id: state.sessionId,
        url: location.href,
        title: document.title,
        started_at: state.startedAt,
        ended_at: endedAt,
        duration_ms: Math.max(0, endedAt - (state.startedAt || endedAt)),
        total_samples: allRawSamples.length,
        valid_samples: counts.analysis_eligible_samples,
        invalid_samples: Math.max(0, allRawSamples.length - counts.analysis_eligible_samples),
        sample_counts: counts,
        diagnostic_mode: state.diagnosticMode,
        max_scroll_depth_px: Math.max(0, ...exposureTracker.getExposures().map((item) => item.scroll_y + item.viewport_height)),
        page_height: document.documentElement.scrollHeight,
        viewport_width: window.innerWidth,
        viewport_height: window.innerHeight
      },
      session_id: state.sessionId,
      started_at: state.startedAt,
      ended_at: endedAt,
      page_url: location.href,
      task_goal_aoi_id: state.taskGoalAoiId,
      calibration_quality: {
        status: window.EyeGazeCoordinateMapper.getMappingMetadata().status,
        estimated_error_px: window.EyeGazeCoordinateMapper.getMappingMetadata().median_error_px,
        face_detected: Boolean(lastRawSample?.face_detected),
        quality: lastRawSample?.quality ?? null
      },
      mapping: window.EyeGazeCoordinateMapper.getMappingMetadata(),
      samples: allSamples,
      raw_gaze_samples: allRawSamples,
      viewport_exposures: exposureTracker.getExposures(),
      aoi_snapshots: snapshots,
      aoi_hits: allSamples.filter((sample) => sample.primary_aoi_id && sample.attribution_status === "confident").map((sample) => ({
        sample_id: sample.id,
        sample_timestamp: sample.timestamp,
        aoi_snapshot_id: sample.aoi_snapshot_id,
        aoi_id: sample.primary_aoi_id,
        label: sample.primary_aoi_label,
        aoi_path: sample.aoi_path
      })),
      events: state.events,
      fixations: state.fixations,
      heatmap: {},
      metrics: {},
      privacy: {
        local_only: true,
        screenshots_saved: false,
        page_text_exported: "limited_aoi_labels_only"
      }
    };
    try {
      report.metrics = state.diagnosticMode ? { disabled_reason: "diagnostic_mode" } : window.EyeGazeMetricsEngine.calculateMetrics(report);
      report.heatmap = report.metrics.heatmap || {};
    } catch (error) {
      report.metrics = { error: error.message };
    }
    state.recording = false;
    updateFloatingOverlay();
    if (reason === "floating_export") {
      await requestRuntime({ type: "session_report", report, summary: summarizeReport(report), fullReportAvailableInPage: true });
    }
    state.totalRawSamples = 0;
    state.totalMappedSamples = 0;
    return report;
  }

  function setupEventLogging() {
    window.addEventListener("scroll", () => {
      if (!state.recording) return;
      state.scrollState = "active";
      window.clearTimeout(state.scrollTimer);
      state.scrollTimer = window.setTimeout(() => {
        state.scrollState = "settling";
        state.scrollTimer = window.setTimeout(() => {
          state.scrollState = "stable";
          createSnapshot("scroll_stop");
          exposureTracker.record();
        }, SCROLL_SETTLE_MS);
      }, 50);
      logEvent("scroll");
      exposureTracker.record();
    }, { passive: true });
    window.addEventListener("resize", () => {
      if (!state.recording) return;
      logEvent("resize", { width: window.innerWidth, height: window.innerHeight });
      exposureTracker.record();
      scheduleSnapshot("resize");
      updateFloatingOverlay();
    }, { passive: true });
    document.addEventListener("click", (event) => {
      const target = event.target?.closest?.("button,a,input,select,textarea,[role='button'],[role='link']");
      logEvent("click", {
        viewport_x: event.clientX,
        viewport_y: event.clientY,
        document_x: event.clientX + window.scrollX,
        document_y: event.clientY + window.scrollY,
        target_label: target ? (target.getAttribute("aria-label") || target.getAttribute("data-aoi") || target.tagName).trim().slice(0, 80) : null
      });
    }, true);
    document.addEventListener("keydown", (event) => logEvent("keydown", { key: event.key }), true);
    document.addEventListener("visibilitychange", () => logEvent("visibility_change", { visibility_state: document.visibilityState }));
    window.addEventListener("popstate", () => {
      logEvent("route_change");
      scheduleSnapshot("route_change");
    });
    window.addEventListener("hashchange", () => {
      logEvent("route_change");
      scheduleSnapshot("route_change");
    });
    const pushState = history.pushState;
    const replaceState = history.replaceState;
    history.pushState = function (...args) {
      const result = pushState.apply(this, args);
      checkRouteChange();
      return result;
    };
    history.replaceState = function (...args) {
      const result = replaceState.apply(this, args);
      checkRouteChange();
      return result;
    };
    window.setInterval(checkRouteChange, 1000);
    new MutationObserver(() => {
      if (!state.recording) return;
      logEvent("dom_mutation");
      scheduleSnapshot("dom_mutation");
    }).observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["class", "style", "aria-label", "role", "data-aoi", "data-section"]
    });
  }

  function checkRouteChange() {
    if (location.href === state.lastHref) return;
    state.lastHref = location.href;
    logEvent("route_change");
    scheduleSnapshot("route_change");
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message.type === "eye_gaze_ping") {
      sendResponse({ ok: true });
      return false;
    }
    if (message.type === "eye_gaze_start_session") startSession(message.sessionId, { diagnosticMode: message.diagnosticMode });
    if (message.type === "eye_gaze_stop_session") {
      finalizeSession("stop_recording").then((report) => sendResponse({ ok: true, report }));
      return true;
    }
    if (message.type === "eye_gaze_finalize_session") {
      finalizeSession(message.reason).then((report) => sendResponse({ ok: true, report })).catch((error) => sendResponse({ ok: false, error: error.message }));
      return true;
    }
    if (message.type === "eye_gaze_sample") handleGazeSample(message.sample);
    if (message.type === "eye_gaze_start_mapping_calibration") {
      startMappingCalibration();
      sendResponse({ ok: true, mapping: window.EyeGazeCoordinateMapper.getMappingMetadata() });
      return false;
    }
    if (message.type === "eye_gaze_reset_mapping") {
      sendResponse({ ok: true, mapping: resetMappingCalibration() });
      return false;
    }
    if (message.type === "eye_gaze_get_mapping") {
      sendResponse({ ok: true, mapping: window.EyeGazeCoordinateMapper.getMappingMetadata() });
      return false;
    }
    if (message.type === "eye_gaze_start_mapping_validation") {
      startMappingValidation();
      sendResponse({ ok: true, mapping: window.EyeGazeCoordinateMapper.getMappingMetadata() });
      return false;
    }
    if (message.type === "eye_gaze_overlay_toggle") window.EyeGazeOverlay.setEnabled(message.key, message.enabled);
    if (message.type === "eye_gaze_set_goal") state.taskGoalAoiId = message.aoiId || null;
    return false;
  });

  setupEventLogging();
  updateFloatingOverlay();
})();
