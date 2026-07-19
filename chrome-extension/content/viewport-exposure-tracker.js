(function (root, factory) {
  const api = factory(root);
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (root && root.window) root.window.EyeGazeViewportExposureTracker = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function (root) {
  const DEFAULT_INTERVAL_MS = 500;

  function win() {
    return root.window || root;
  }

  function documentSize() {
    const w = win();
    const doc = w.document?.documentElement;
    const body = w.document?.body;
    return {
      width: Math.max(doc?.scrollWidth || 0, body?.scrollWidth || 0, w.innerWidth || 0),
      height: Math.max(doc?.scrollHeight || 0, body?.scrollHeight || 0, w.innerHeight || 0)
    };
  }

  function currentExposure(timestamp = Date.now()) {
    const w = win();
    const size = documentSize();
    return {
      timestamp,
      scroll_x: w.scrollX || 0,
      scroll_y: w.scrollY || 0,
      visible_document_rect: {
        x: w.scrollX || 0,
        y: w.scrollY || 0,
        width: w.innerWidth || 0,
        height: w.innerHeight || 0
      },
      viewport_width: w.innerWidth || 0,
      viewport_height: w.innerHeight || 0,
      document_width: size.width,
      document_height: size.height
    };
  }

  function intersectionArea(a, b) {
    if (!a || !b) return 0;
    const left = Math.max(a.x, b.x);
    const top = Math.max(a.y, b.y);
    const right = Math.min(a.x + a.width, b.x + b.width);
    const bottom = Math.min(a.y + a.height, b.y + b.height);
    return Math.max(0, right - left) * Math.max(0, bottom - top);
  }

  function rectArea(rect) {
    return Math.max(0, rect?.width || 0) * Math.max(0, rect?.height || 0);
  }

  function snapshotForTime(snapshots, timestamp) {
    const ordered = (snapshots || []).slice().sort((a, b) => (a.captured_at || a.timestamp || 0) - (b.captured_at || b.timestamp || 0));
    let selected = ordered[0] || null;
    ordered.forEach((snapshot) => {
      if ((snapshot.captured_at || snapshot.timestamp || 0) <= timestamp) selected = snapshot;
    });
    return selected;
  }

  function computeVisibleTimeByAoi(snapshots, exposures) {
    const visible = {};
    const sorted = (exposures || []).slice().sort((a, b) => a.timestamp - b.timestamp);
    for (let index = 0; index < sorted.length; index += 1) {
      const exposure = sorted[index];
      const next = sorted[index + 1];
      const duration = Math.max(0, (next?.timestamp || exposure.timestamp) - exposure.timestamp);
      if (!duration && index < sorted.length - 1) continue;
      const snapshot = snapshotForTime(snapshots, exposure.timestamp);
      (snapshot?.aois || []).forEach((aoi) => {
        const area = rectArea(aoi.document_rect);
        if (!area) return;
        const overlap = intersectionArea(aoi.document_rect, exposure.visible_document_rect);
        if (!overlap) return;
        const ratio = Math.min(1, overlap / area);
        visible[aoi.id] ||= {
          aoi_id: aoi.id,
          label: aoi.label,
          type: aoi.type,
          selector: aoi.selector,
          visible_time_ms: 0,
          first_visible_at: exposure.timestamp
        };
        visible[aoi.id].visible_time_ms += duration * ratio;
        visible[aoi.id].first_visible_at = Math.min(visible[aoi.id].first_visible_at, exposure.timestamp);
      });
    }
    return visible;
  }

  function createTracker(options = {}) {
    const exposures = [];
    let intervalId = null;
    const intervalMs = options.intervalMs || DEFAULT_INTERVAL_MS;

    function record(timestamp = Date.now()) {
      const exposure = currentExposure(timestamp);
      exposures.push(exposure);
      return exposure;
    }

    function start() {
      record();
      stop();
      intervalId = win().setInterval(() => record(), intervalMs);
    }

    function stop() {
      if (intervalId) win().clearInterval(intervalId);
      intervalId = null;
    }

    function reset() {
      stop();
      exposures.length = 0;
    }

    return {
      getExposures: () => exposures.slice(),
      record,
      reset,
      start,
      stop
    };
  }

  return {
    computeVisibleTimeByAoi,
    createTracker,
    currentExposure,
    intersectionArea
  };
});
