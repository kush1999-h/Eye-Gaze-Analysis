(function (root, factory) {
  const api = factory(root);
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (root && root.window) root.window.EyeGazeMetricsEngine = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function (root) {
  const BIN_SIZE = 100;
  const BAND_HEIGHT = 500;

  function groupBy(items, keyFn) {
    return (items || []).reduce((acc, item) => {
      const key = keyFn(item);
      if (!key) return acc;
      acc[key] ||= [];
      acc[key].push(item);
      return acc;
    }, {});
  }

  function dwellByAoi(fixationsByAoi) {
    return Object.fromEntries(Object.entries(fixationsByAoi).map(([aoiId, fixations]) => [
      aoiId,
      fixations.reduce((sum, fixation) => sum + fixation.duration_ms, 0)
    ]));
  }

  function fixationCountByAoi(fixationsByAoi) {
    return Object.fromEntries(Object.entries(fixationsByAoi).map(([aoiId, fixations]) => [aoiId, fixations.length]));
  }

  function firstFixationByAoi(fixationsByAoi, startedAt) {
    return Object.fromEntries(Object.entries(fixationsByAoi).map(([aoiId, fixations]) => [
      aoiId,
      Math.max(0, fixations[0].start_time - startedAt)
    ]));
  }

  function allAois(snapshots) {
    const byId = {};
    (snapshots || []).forEach((snapshot) => {
      (snapshot.aois || []).forEach((aoi) => {
        byId[aoi.id] ||= aoi;
      });
    });
    return Object.values(byId);
  }

  function computeVisibleTime(snapshots, exposures) {
    const tracker = root.window?.EyeGazeViewportExposureTracker || root.EyeGazeViewportExposureTracker;
    if (tracker?.computeVisibleTimeByAoi) return tracker.computeVisibleTimeByAoi(snapshots, exposures);
    return {};
  }

  function firstGazeByAoi(samples, startedAt) {
    const result = {};
    (samples || []).forEach((sample) => {
      if (sample.analysis_eligible === false || sample.attribution_status === "ambiguous" || !sample.aoi_id) return;
      result[sample.aoi_id] ??= Math.max(0, sample.timestamp - startedAt);
    });
    return result;
  }

  function heatmap(samples, binSize = BIN_SIZE) {
    const bins = {};
    (samples || []).forEach((sample) => {
      if (sample.analysis_eligible === false || !sample.face_detected || !sample.in_viewport || sample.quality < 0.35) return;
      const x = Math.floor(sample.document_x / binSize) * binSize;
      const y = Math.floor(sample.document_y / binSize) * binSize;
      const key = `${x}:${y}`;
      bins[key] ||= { x, y, width: binSize, height: binSize, sample_count: 0, dwell_ms: 0, weight: 0 };
      bins[key].sample_count += 1;
      bins[key].dwell_ms += 33;
      bins[key].weight += sample.quality || 1;
    });
    return {
      bin_size: binSize,
      bins: Object.values(bins).sort((a, b) => b.weight - a.weight)
    };
  }

  function verticalBands(samples, exposures, documentHeight, bandHeight = BAND_HEIGHT) {
    const count = Math.max(1, Math.ceil(documentHeight / bandHeight));
    const bands = Array.from({ length: count }, (_, index) => ({
      y: index * bandHeight,
      height: bandHeight,
      visible_time_ms: 0,
      dwell_time_ms: 0,
      sample_count: 0,
      attention_ratio: 0,
      status: "cold"
    }));
    (exposures || []).forEach((exposure, index) => {
      const next = exposures[index + 1];
      const duration = Math.max(0, (next?.timestamp || exposure.timestamp) - exposure.timestamp);
      bands.forEach((band) => {
        const top = Math.max(band.y, exposure.visible_document_rect.y);
        const bottom = Math.min(band.y + band.height, exposure.visible_document_rect.y + exposure.visible_document_rect.height);
        if (bottom > top) band.visible_time_ms += duration * ((bottom - top) / band.height);
      });
    });
    (samples || []).forEach((sample) => {
      const band = bands[Math.min(bands.length - 1, Math.max(0, Math.floor(sample.document_y / bandHeight)))];
      band.sample_count += 1;
      band.dwell_time_ms += 33;
    });
    bands.forEach((band) => {
      band.attention_ratio = band.visible_time_ms ? band.dwell_time_ms / band.visible_time_ms : 0;
      if (band.attention_ratio >= 0.2) band.status = "hot";
      else if (band.attention_ratio >= 0.05) band.status = "warm";
    });
    return bands;
  }

  function statusFor(visibleTime, dwellTime, fixationCount) {
    if (!visibleTime) return "unseen";
    if (visibleTime < 1000 && fixationCount === 0) return "skipped";
    if (dwellTime >= 150 || fixationCount > 0) return "noticed";
    if (visibleTime >= 1000 && dwellTime < 150 && fixationCount === 0) return "ignored";
    return "weak_attention";
  }

  function aoiMetrics(report, byAoi, visibleByAoi) {
    const startedAt = report.session?.started_at || report.started_at || 0;
    const dwell = dwellByAoi(byAoi);
    const fixationCounts = fixationCountByAoi(byAoi);
    const firstFixation = firstFixationByAoi(byAoi, startedAt);
    const firstGaze = firstGazeByAoi(report.samples || report.viewport_samples || [], startedAt);
    return allAois(report.aoi_snapshots).map((aoi) => {
      const visible = visibleByAoi[aoi.id] || {};
      const visibleTime = visible.visible_time_ms || 0;
      const dwellTime = dwell[aoi.id] || 0;
      const fixationCount = fixationCounts[aoi.id] || 0;
      return {
        aoi_id: aoi.id,
        label: aoi.label,
        type: aoi.type,
        role: aoi.role,
        selector: aoi.selector,
        is_cta: Boolean(aoi.is_cta),
        visible_time_ms: visibleTime,
        dwell_time_ms: dwellTime,
        fixation_count: fixationCount,
        first_visible_at_ms: visible.first_visible_at == null ? null : Math.max(0, visible.first_visible_at - startedAt),
        first_gaze_at_ms: firstGaze[aoi.id] ?? null,
        first_fixation_at_ms: firstFixation[aoi.id] ?? null,
        attention_ratio: visibleTime ? dwellTime / visibleTime : 0,
        status: statusFor(visibleTime, dwellTime, fixationCount)
      };
    });
  }

  function scrollBehavior(exposures, documentHeight) {
    const sorted = (exposures || []).slice().sort((a, b) => a.timestamp - b.timestamp);
    let totalDistance = 0;
    let upwardRevisits = 0;
    for (let i = 1; i < sorted.length; i += 1) {
      const delta = sorted[i].scroll_y - sorted[i - 1].scroll_y;
      totalDistance += Math.abs(delta);
      if (delta < -120) upwardRevisits += 1;
    }
    const maxDepth = sorted.reduce((max, item) => Math.max(max, item.scroll_y + item.viewport_height), 0);
    const duration = sorted.length > 1 ? sorted[sorted.length - 1].timestamp - sorted[0].timestamp : 0;
    return {
      total_scroll_distance_px: totalDistance,
      max_scroll_depth_px: maxDepth,
      max_scroll_depth_percent: documentHeight ? Math.min(1, maxDepth / documentHeight) : 0,
      reached_bottom: documentHeight ? maxDepth >= documentHeight - 24 : false,
      average_scroll_speed_px_s: duration ? totalDistance / (duration / 1000) : 0,
      revisit_count: upwardRevisits
    };
  }

  function missedCtas(aoiRows) {
    const ctas = aoiRows.filter((row) => row.is_cta);
    const missed = ctas.filter((row) => ["ignored", "skipped", "unseen"].includes(row.status));
    return {
      missed_cta_rate: ctas.length ? missed.length / ctas.length : 0,
      missed_ctas: missed.map((row) => ({ id: row.aoi_id, label: row.label, status: row.status })),
      total_ctas: ctas.length
    };
  }

  function calculateMetrics(report) {
    const samples = (report.samples || report.viewport_samples || []).filter((sample) => sample.analysis_eligible !== false);
    const fixations = (report.fixations || []).filter((fixation) => fixation.attribution_status !== "ambiguous");
    const exposures = report.viewport_exposures || [];
    const snapshots = report.aoi_snapshots || [];
    const latestSnapshot = snapshots.at(-1);
    const documentHeight = latestSnapshot?.document_height || report.session?.page_height || 1;
    const byAoi = groupBy(fixations, (fixation) => fixation.aoi_id);
    const visibleByAoi = computeVisibleTime(snapshots, exposures);
    const aoiRows = aoiMetrics(report, byAoi, visibleByAoi);
    const missed = missedCtas(aoiRows);
    const heat = heatmap(samples);
    const bands = verticalBands(samples, exposures, documentHeight);

    return {
      heatmap: heat,
      vertical_attention_bands: bands,
      aoi_metrics: aoiRows,
      section_metrics: aoiRows.filter((row) => row.type === "section"),
      cta_performance: aoiRows.filter((row) => row.is_cta),
      scroll_behavior: scrollBehavior(exposures, documentHeight),
      dwell_time_ms_by_aoi: dwellByAoi(byAoi),
      fixation_count_by_aoi: fixationCountByAoi(byAoi),
      time_to_first_fixation_ms_by_aoi: firstFixationByAoi(byAoi, report.session?.started_at || report.started_at || 0),
      scan_path: fixations.map((fixation) => ({
        fixation_id: fixation.id,
        aoi_id: fixation.aoi_id,
        aoi_label: fixation.aoi_label,
        start_time: fixation.start_time,
        duration_ms: fixation.duration_ms,
        document_x: fixation.centroid_document_x,
        document_y: fixation.centroid_document_y,
        viewport_x: fixation.centroid_viewport_x,
        viewport_y: fixation.centroid_viewport_y
      })),
      missed_cta_rate: missed.missed_cta_rate,
      missed_ctas: missed.missed_ctas,
      total_ctas: missed.total_ctas,
      fixation_metrics: {
        fixation_count: fixations.length,
        average_fixation_duration: fixations.length
          ? fixations.reduce((sum, item) => sum + item.duration_ms, 0) / fixations.length
          : 0,
        longest_fixation: fixations.slice().sort((a, b) => b.duration_ms - a.duration_ms)[0] || null
      }
    };
  }

  return {
    calculateMetrics,
    heatmap,
    statusFor,
    verticalBands
  };
});
