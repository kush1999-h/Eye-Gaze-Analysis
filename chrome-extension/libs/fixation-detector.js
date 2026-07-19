(function () {
  const DEFAULTS = {
    minDurationMs: 120,
    maxRadiusPx: 60,
    minQuality: 0.45,
    maxGapMs: 200
  };

  function distance(a, b) {
    const dx = a.document_x - b.document_x;
    const dy = a.document_y - b.document_y;
    return Math.sqrt(dx * dx + dy * dy);
  }

  function centroid(samples) {
    const count = samples.length || 1;
    return samples.reduce(
      (acc, sample) => {
        acc.document_x += sample.document_x / count;
        acc.document_y += sample.document_y / count;
        acc.viewport_x += sample.viewport_x / count;
        acc.viewport_y += sample.viewport_y / count;
        return acc;
      },
      { document_x: 0, document_y: 0, viewport_x: 0, viewport_y: 0 }
    );
  }

  function buildFixation(samples, index, aois, options = {}) {
    const center = centroid(samples);
    const start = samples[0].timestamp;
    const end = samples[samples.length - 1].timestamp;
    const representative = samples[Math.floor(samples.length / 2)];
    const snapshot = (options.snapshots || []).find((item) => item.id === representative.aoi_snapshot_id);
    const centroidSample = {
      ...representative,
      document_x: center.document_x,
      document_y: center.document_y,
      viewport_x: center.viewport_x,
      viewport_y: center.viewport_y
    };
    const hit = options.matcher?.matchSampleToSnapshot?.(centroidSample, snapshot);
    const aoi = hit || window.EyeGazeAoiDetector?.findAoiAtDocumentPoint(aois || [], center.document_x, center.document_y);
    return {
      id: `fix_${String(index + 1).padStart(3, "0")}`,
      start_time: start,
      end_time: end,
      duration_ms: Math.max(0, end - start),
      centroid_document_x: center.document_x,
      centroid_document_y: center.document_y,
      centroid_viewport_x: center.viewport_x,
      centroid_viewport_y: center.viewport_y,
      sample_count: samples.length,
      aoi_snapshot_id: representative.aoi_snapshot_id || null,
      aoi_id: aoi?.aoi_id || aoi?.id || null,
      aoi_label: aoi?.label || null,
      attribution_status: hit?.attribution_status || (aoi ? "confident" : "none"),
      aoi_path: hit?.aoi_path || [],
      viewport_points: samples.map((sample) => ({
        timestamp: sample.timestamp,
        viewport_x: sample.viewport_x,
        viewport_y: sample.viewport_y
      }))
    };
  }

  function detectFixations(samples, aois = [], options = {}) {
    const config = { ...DEFAULTS, ...options };
    const valid = samples
      .filter((sample) => sample.analysis_eligible !== false
        && sample.face_detected && sample.quality >= config.minQuality && sample.in_viewport)
      .sort((a, b) => a.timestamp - b.timestamp);

    const fixations = [];
    let cluster = [];

    valid.forEach((sample) => {
      if (!cluster.length) {
        cluster.push(sample);
        return;
      }

      const center = centroid(cluster);
      const centerPoint = { document_x: center.document_x, document_y: center.document_y };
      const previous = cluster[cluster.length - 1];
      const boundaryChanged = sample.timestamp - previous.timestamp > config.maxGapMs
        || sample.aoi_snapshot_id !== previous.aoi_snapshot_id
        || sample.route_key !== previous.route_key
        || sample.scroll_state !== "stable";
      if (!boundaryChanged && distance(sample, centerPoint) <= config.maxRadiusPx) {
        cluster.push(sample);
        return;
      }

      if (cluster.length > 1 && cluster[cluster.length - 1].timestamp - cluster[0].timestamp >= config.minDurationMs) {
        fixations.push(buildFixation(cluster, fixations.length, aois, config));
      }
      cluster = [sample];
    });

    if (cluster.length > 1 && cluster[cluster.length - 1].timestamp - cluster[0].timestamp >= config.minDurationMs) {
      fixations.push(buildFixation(cluster, fixations.length, aois, config));
    }

    return fixations;
  }

  window.EyeGazeFixationDetector = {
    detectFixations
  };
})();
