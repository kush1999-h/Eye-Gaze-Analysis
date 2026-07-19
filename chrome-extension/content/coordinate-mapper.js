(function (root, factory) {
  const api = factory(root);
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (root && root.window) root.window.EyeGazeCoordinateMapper = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function (root) {
  const MAPPING_STORAGE_KEY = "eyeGazeUxAnalyzerAffineMapping";
  const LEGACY_OFFSET_KEY = "eyeGazeUxAnalyzerMappingOffset";
  const SAMPLE_PREFIX = "gaze_sample";
  const MAPPING_LIMITS = Object.freeze({
    minScale: 0.70,
    maxScale: 1.50,
    maxShear: 0.30,
    goodMedian: 50,
    goodP90: 90,
    usableMedian: 75,
    usableP90: 130,
    maxTargetError: 200,
    minTargetSamples: 20
  });
  const STALE_KEYS = [
    "devicePixelRatio",
    "viewportWidth",
    "viewportHeight",
    "outerWidth",
    "outerHeight",
    "screenX",
    "screenY",
    "visualViewportWidth",
    "visualViewportHeight",
    "visualViewportScale"
  ];
  let sampleSequence = 0;

  function win() {
    return root.window || root;
  }

  function storage() {
    try {
      return win().localStorage || null;
    } catch (_error) {
      return null;
    }
  }

  function num(value, fallback = 0) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : fallback;
  }

  function median(values) {
    const sorted = values.filter(Number.isFinite).slice().sort((a, b) => a - b);
    if (!sorted.length) return 0;
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  }

  function percentile(values, p) {
    const sorted = values.filter(Number.isFinite).slice().sort((a, b) => a - b);
    if (!sorted.length) return 0;
    const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
    return sorted[index];
  }

  function getRouteKey() {
    const w = win();
    return `${w.location?.origin || ""}${w.location?.pathname || ""}${w.location?.search || ""}`;
  }

  function getDocumentSize() {
    const w = win();
    const doc = w.document?.documentElement;
    const body = w.document?.body;
    return {
      width: Math.max(doc?.scrollWidth || 0, body?.scrollWidth || 0, w.innerWidth || 0),
      height: Math.max(doc?.scrollHeight || 0, body?.scrollHeight || 0, w.innerHeight || 0)
    };
  }

  function getLayoutMetadata(timestamp = Date.now()) {
    const w = win();
    return {
      devicePixelRatio: num(w.devicePixelRatio, 1),
      viewportWidth: num(w.innerWidth),
      viewportHeight: num(w.innerHeight),
      outerWidth: num(w.outerWidth),
      outerHeight: num(w.outerHeight),
      screenX: num(w.screenX),
      screenY: num(w.screenY),
      visualViewportWidth: num(w.visualViewport?.width, num(w.innerWidth)),
      visualViewportHeight: num(w.visualViewport?.height, num(w.innerHeight)),
      visualViewportScale: num(w.visualViewport?.scale, 1),
      timestamp
    };
  }

  function layoutDiffers(saved = {}, current = getLayoutMetadata()) {
    const changed = [];
    STALE_KEYS.forEach((key) => {
      const tolerance = key === "visualViewportScale" || key === "devicePixelRatio" ? 0.01 : 1;
      if (Math.abs(num(saved[key]) - num(current[key])) > tolerance) changed.push(key);
    });
    return {
      stale: changed.length > 0,
      changed
    };
  }

  function estimateViewportOrigin() {
    const w = win();
    const horizontalChrome = Math.max(0, num(w.outerWidth) - num(w.innerWidth));
    const verticalChrome = Math.max(0, num(w.outerHeight) - num(w.innerHeight));
    return {
      x: num(w.screenX) + horizontalChrome / 2,
      y: num(w.screenY) + verticalChrome - horizontalChrome / 2
    };
  }

  function fallbackMapScreenToViewport(screenX, screenY) {
    const w = win();
    const origin = estimateViewportOrigin();
    const dpr = num(w.devicePixelRatio, 1) || 1;
    return {
      viewport_x: (screenX - origin.x) / dpr,
      viewport_y: (screenY - origin.y) / dpr,
      mode: "estimated_origin"
    };
  }

  function getMappingCalibration() {
    try {
      const raw = storage()?.getItem(MAPPING_STORAGE_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch (_error) {
      return null;
    }
  }

  function saveMapping(mapping) {
    storage()?.setItem(MAPPING_STORAGE_KEY, JSON.stringify(mapping));
    storage()?.removeItem(LEGACY_OFFSET_KEY);
    return mapping;
  }

  function clearOffset() {
    storage()?.removeItem(MAPPING_STORAGE_KEY);
    storage()?.removeItem(LEGACY_OFFSET_KEY);
    return getMappingMetadata();
  }

  function getMappingTargets(width = win().innerWidth, height = win().innerHeight) {
    const xs = [0.1, 0.5, 0.9].map((ratio) => Math.round(width * ratio));
    const ys = [0.1, 0.5, 0.9].map((ratio) => Math.round(height * ratio));
    const labels = ["Top", "Middle", "Bottom"];
    const columns = ["left", "center", "right"];
    const targets = [];
    ys.forEach((y, row) => {
      xs.forEach((x, col) => {
        targets.push({
          id: `target_${row}_${col}`,
          label: `${labels[row]} ${columns[col]}`,
          x,
          y,
          viewport_x: x,
          viewport_y: y
        });
      });
    });
    return targets;
  }

  function solve3x3(matrix, vector) {
    const a = matrix.map((row, index) => row.concat(vector[index]));
    for (let col = 0; col < 3; col += 1) {
      let pivot = col;
      for (let row = col + 1; row < 3; row += 1) {
        if (Math.abs(a[row][col]) > Math.abs(a[pivot][col])) pivot = row;
      }
      if (Math.abs(a[pivot][col]) < 1e-9) return null;
      if (pivot !== col) [a[pivot], a[col]] = [a[col], a[pivot]];
      const div = a[col][col];
      for (let k = col; k < 4; k += 1) a[col][k] /= div;
      for (let row = 0; row < 3; row += 1) {
        if (row === col) continue;
        const factor = a[row][col];
        for (let k = col; k < 4; k += 1) a[row][k] -= factor * a[col][k];
      }
    }
    return [a[0][3], a[1][3], a[2][3]];
  }

  function fitAxis(points, outputKey) {
    const normal = [
      [0, 0, 0],
      [0, 0, 0],
      [0, 0, 0]
    ];
    const target = [0, 0, 0];
    points.forEach((point) => {
      const row = [num(point.screen_x), num(point.screen_y), 1];
      const value = num(point[outputKey]);
      for (let i = 0; i < 3; i += 1) {
        target[i] += row[i] * value;
        for (let j = 0; j < 3; j += 1) normal[i][j] += row[i] * row[j];
      }
    });
    return solve3x3(normal, target);
  }

  function applyTransform(transform, screenX, screenY) {
    return {
      viewport_x: transform.a * screenX + transform.b * screenY + transform.c,
      viewport_y: transform.d * screenX + transform.e * screenY + transform.f,
      mode: "affine"
    };
  }

  function evaluateTransform(transform, points) {
    const errors = points.map((point) => {
      const mapped = applyTransform(transform, point.screen_x, point.screen_y);
      const dx = mapped.viewport_x - point.viewport_x;
      const dy = mapped.viewport_y - point.viewport_y;
      return Math.sqrt(dx * dx + dy * dy);
    });
    const medianError = median(errors);
    const p90Error = percentile(errors, 90);
    const maxError = errors.length ? Math.max(...errors) : Infinity;
    const geometryValid = transform.a >= MAPPING_LIMITS.minScale
      && transform.a <= MAPPING_LIMITS.maxScale
      && transform.e >= MAPPING_LIMITS.minScale
      && transform.e <= MAPPING_LIMITS.maxScale
      && Math.abs(transform.b) <= MAPPING_LIMITS.maxShear
      && Math.abs(transform.d) <= MAPPING_LIMITS.maxShear;
    let status = "poor";
    if (geometryValid && maxError <= MAPPING_LIMITS.maxTargetError) {
      if (medianError <= MAPPING_LIMITS.goodMedian && p90Error <= MAPPING_LIMITS.goodP90) status = "good";
      else if (medianError <= MAPPING_LIMITS.usableMedian && p90Error <= MAPPING_LIMITS.usableP90) status = "usable";
    }
    return {
      median_error_px: medianError,
      p90_error_px: p90Error,
      max_error_px: maxError,
      geometry_valid: geometryValid,
      status,
      errors
    };
  }

  function fitAffineMapping(points, layout = getLayoutMetadata()) {
    if (!Array.isArray(points) || points.length < 3) {
      throw new Error("At least three calibration targets are required.");
    }
    const xFit = fitAxis(points, "viewport_x");
    const yFit = fitAxis(points, "viewport_y");
    if (!xFit || !yFit) {
      throw new Error("Could not solve affine mapping from calibration targets.");
    }
    const transform = {
      a: xFit[0],
      b: xFit[1],
      c: xFit[2],
      d: yFit[0],
      e: yFit[1],
      f: yFit[2]
    };
    const quality = evaluateTransform(transform, points);
    return {
      calibrated: true,
      mode: "affine",
      transform,
      layout,
      quality,
      sampleCount: points.reduce((sum, point) => sum + (point.sample_count || 1), 0),
      targets: points,
      updatedAt: Date.now()
    };
  }

  function buildCalibrationPoint(target, samples) {
    const valid = (samples || []).filter((sample) => Number.isFinite(sample.screen_x)
      && Number.isFinite(sample.screen_y)
      && Number(sample.quality ?? 1) >= 0.35);
    if (valid.length < MAPPING_LIMITS.minTargetSamples) {
      throw new Error(`${target.label || target.id} needs at least ${MAPPING_LIMITS.minTargetSamples} stable samples.`);
    }
    const centerX = median(valid.map((sample) => sample.screen_x));
    const centerY = median(valid.map((sample) => sample.screen_y));
    const distances = valid.map((sample) => Math.hypot(sample.screen_x - centerX, sample.screen_y - centerY));
    const stabilityP90 = percentile(distances, 90);
    if (stabilityP90 > 80) {
      throw new Error(`${target.label || target.id} was unstable (${stabilityP90.toFixed(1)}px p90). Please retry it.`);
    }
    return {
      target_id: target.id,
      label: target.label,
      screen_x: centerX,
      screen_y: centerY,
      viewport_x: target.viewport_x ?? target.x,
      viewport_y: target.viewport_y ?? target.y,
      sample_count: valid.length,
      stability_p90_px: stabilityP90
    };
  }

  function setAffineMapping(points) {
    const candidate = fitAffineMapping(points, getLayoutMetadata());
    if (!candidate.quality || candidate.quality.status === "poor") {
      const error = new Error(
        `Mapping rejected: median ${candidate.quality?.median_error_px?.toFixed(1) ?? "?"}px, `
        + `p90 ${candidate.quality?.p90_error_px?.toFixed(1) ?? "?"}px, `
        + `max ${candidate.quality?.max_error_px?.toFixed(1) ?? "?"}px.`
      );
      error.mapping = candidate;
      throw error;
    }
    return saveMapping(candidate);
  }

  function mapScreenToViewport(sample) {
    const screenX = num(sample.screen_x ?? sample.x_px);
    const screenY = num(sample.screen_y ?? sample.y_px);
    const calibration = getMappingCalibration();
    const currentLayout = getLayoutMetadata();
    const staleInfo = calibration?.layout ? layoutDiffers(calibration.layout, currentLayout) : { stale: false, changed: [] };
    const mapped = calibration?.calibrated && calibration.transform
      ? applyTransform(calibration.transform, screenX, screenY)
      : fallbackMapScreenToViewport(screenX, screenY);
    const w = win();
    return {
      ...mapped,
      in_viewport: mapped.viewport_x >= 0
        && mapped.viewport_y >= 0
        && mapped.viewport_x <= num(w.innerWidth)
        && mapped.viewport_y <= num(w.innerHeight),
      mapping: getMappingMetadata(calibration, currentLayout, staleInfo)
    };
  }

  function mapViewportToDocument(viewportPoint) {
    const w = win();
    return {
      document_x: viewportPoint.viewport_x + num(w.scrollX),
      document_y: viewportPoint.viewport_y + num(w.scrollY)
    };
  }

  function mapGazeSample(sample, options = {}) {
    const w = win();
    const viewport = mapScreenToViewport(sample);
    const documentPoint = mapViewportToDocument(viewport);
    const documentSize = getDocumentSize();
    const timestamp = num(sample.timestamp, Date.now());
    const mapped = {
      id: options.id || `${SAMPLE_PREFIX}_${timestamp}_${sampleSequence += 1}`,
      type: "normalized_gaze_sample",
      timestamp,
      screen_x: num(sample.screen_x ?? sample.x_px),
      screen_y: num(sample.screen_y ?? sample.y_px),
      viewport_x: viewport.viewport_x,
      viewport_y: viewport.viewport_y,
      document_x: documentPoint.document_x,
      document_y: documentPoint.document_y,
      scroll_x: num(w.scrollX),
      scroll_y: num(w.scrollY),
      viewport_width: num(w.innerWidth),
      viewport_height: num(w.innerHeight),
      document_width: documentSize.width,
      document_height: documentSize.height,
      device_pixel_ratio: num(w.devicePixelRatio, 1),
      route_key: getRouteKey(),
      url: w.location?.href || "",
      quality: num(sample.quality),
      face_detected: Boolean(sample.face_detected),
      in_viewport: viewport.in_viewport,
      aoi_snapshot_id: options.aoiSnapshotId || null,
      mapping_quality: viewport.mapping?.quality?.status || viewport.mapping?.status || "uncalibrated",
      mapping_stale: Boolean(viewport.mapping?.stale)
    };
    mapped.model_valid = Boolean(mapped.face_detected && Number.isFinite(mapped.screen_x) && Number.isFinite(mapped.screen_y));
    mapped.mapping_valid = Boolean(viewport.mapping?.calibrated
      && !mapped.mapping_stale
      && ["good", "usable"].includes(mapped.mapping_quality));
    mapped.in_document = mapped.document_x >= 0
      && mapped.document_y >= 0
      && mapped.document_x <= mapped.document_width
      && mapped.document_y <= mapped.document_height;
    mapped.scroll_state = options.scrollState || "stable";
    mapped.invalid_reasons = [];
    if (!mapped.model_valid) mapped.invalid_reasons.push("model_invalid");
    if (!mapped.mapping_valid) mapped.invalid_reasons.push(mapped.mapping_stale ? "mapping_stale" : "mapping_poor");
    if (!mapped.in_viewport) mapped.invalid_reasons.push("outside_viewport");
    if (!mapped.in_document) mapped.invalid_reasons.push("outside_document");
    if (mapped.scroll_state !== "stable") mapped.invalid_reasons.push(`scroll_${mapped.scroll_state}`);
    if (mapped.quality < (options.minQuality ?? 0.35)) mapped.invalid_reasons.push("low_quality");
    if (options.sampleGapMs > 200) mapped.invalid_reasons.push("sample_gap");
    mapped.analysis_eligible = mapped.invalid_reasons.length === 0;
    return mapped;
  }

  function getMappingMetadata(calibration = getMappingCalibration(), currentLayout = getLayoutMetadata(), staleInfo = null) {
    const diff = staleInfo || (calibration?.layout ? layoutDiffers(calibration.layout, currentLayout) : { stale: false, changed: [] });
    const origin = estimateViewportOrigin();
    const effectiveQuality = calibration?.transform && calibration?.targets?.length >= 3
      ? evaluateTransform(calibration.transform, calibration.targets)
      : (calibration?.mode === "legacy_offset" ? { ...(calibration?.quality || {}), status: "poor", geometry_valid: false } : calibration?.quality);
    return {
      calibrated: Boolean(calibration?.calibrated),
      mode: calibration?.mode || "estimated_origin",
      transform: calibration?.transform || null,
      layout: calibration?.layout || null,
      currentLayout,
      stale: Boolean(calibration?.calibrated && diff.stale),
      stale_reasons: diff.changed,
      status: effectiveQuality?.status || (calibration?.calibrated ? "unknown" : "uncalibrated"),
      quality: effectiveQuality || null,
      devicePixelRatio: currentLayout.devicePixelRatio,
      viewportWidth: currentLayout.viewportWidth,
      viewportHeight: currentLayout.viewportHeight,
      outerWidth: currentLayout.outerWidth,
      outerHeight: currentLayout.outerHeight,
      screenX: currentLayout.screenX,
      screenY: currentLayout.screenY,
      estimatedOriginX: origin.x,
      estimatedOriginY: origin.y,
      updatedAt: calibration?.updatedAt || null,
      sampleCount: calibration?.sampleCount || 0,
      median_error_px: effectiveQuality?.median_error_px ?? null,
      p90_error_px: effectiveQuality?.p90_error_px ?? null
    };
  }

  // Backward-compatible wrapper used by older panel/reset code.
  function setOffset(offset) {
    const transform = {
      a: 1,
      b: 0,
      c: num(offset.offsetX ?? offset.x),
      d: 0,
      e: 1,
      f: num(offset.offsetY ?? offset.y)
    };
    return saveMapping({
      calibrated: Boolean(offset.calibrated),
      mode: "legacy_offset",
      transform,
      layout: getLayoutMetadata(),
      quality: {
        median_error_px: num(offset.meanErrorPx),
        p90_error_px: num(offset.meanErrorPx),
        status: "usable",
        errors: []
      },
      sampleCount: num(offset.sampleCount),
      targets: [],
      updatedAt: Date.now()
    });
  }

  return {
    MAPPING_LIMITS,
    buildCalibrationPoint,
    clearOffset,
    evaluateTransform,
    fitAffineMapping,
    getDocumentSize,
    getLayoutMetadata,
    getMappingCalibration,
    getMappingMetadata,
    getMappingTargets,
    layoutDiffers,
    mapGazeSample,
    mapScreenToViewport,
    mapViewportToDocument,
    median,
    percentile,
    setAffineMapping,
    setOffset
  };
});
