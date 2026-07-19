(function (root, factory) {
  const api = factory(root);
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (root && root.window) root.window.EyeGazeAoiSnapshotManager = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function (root) {
  const MAX_SNAPSHOTS = 80;
  const GEOMETRY_TOLERANCE_PX = 2;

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

  function rectSignature(rect) {
    if (!rect) return "none";
    return [
      Math.round((rect.x || 0) / GEOMETRY_TOLERANCE_PX),
      Math.round((rect.y || 0) / GEOMETRY_TOLERANCE_PX),
      Math.round((rect.width || 0) / GEOMETRY_TOLERANCE_PX),
      Math.round((rect.height || 0) / GEOMETRY_TOLERANCE_PX)
    ].join(":");
  }

  function snapshotSignature(aois) {
    return (aois || [])
      .map((aoi) => `${aoi.id}|${aoi.is_fixed_or_sticky ? "fixed" : "doc"}|${rectSignature(aoi.document_rect)}|${rectSignature(aoi.viewport_rect)}`)
      .sort()
      .join(";");
  }

  function createManager(options = {}) {
    const snapshots = [];
    const maxSnapshots = options.maxSnapshots || MAX_SNAPSHOTS;

    function latest() {
      return snapshots[snapshots.length - 1] || null;
    }

    function createSnapshot(reason, config = {}) {
      const w = win();
      const aois = config.aois || w.EyeGazeAoiDetector?.detectAOIs?.() || [];
      const capturedAt = config.timestamp || Date.now();
      const size = documentSize();
      const signature = snapshotSignature(aois);
      const current = latest();
      if (!config.force && current?.signature === signature) {
        return current;
      }
      const snapshot = {
        id: `snapshot_${String(snapshots.length + 1).padStart(3, "0")}`,
        url: w.location?.href || "",
        title: w.document?.title || "",
        reason,
        scroll_x: w.scrollX || 0,
        scroll_y: w.scrollY || 0,
        viewport_width: w.innerWidth || 0,
        viewport_height: w.innerHeight || 0,
        document_width: size.width,
        document_height: size.height,
        captured_at: capturedAt,
        timestamp: capturedAt,
        signature,
        aois
      };
      snapshots.push(snapshot);
      while (snapshots.length > maxSnapshots) snapshots.shift();
      return snapshot;
    }

    function findSnapshot(id) {
      return snapshots.find((snapshot) => snapshot.id === id) || latest();
    }

    function reset() {
      snapshots.length = 0;
    }

    return {
      createSnapshot,
      findSnapshot,
      getSnapshots: () => snapshots.slice(),
      latest,
      reset
    };
  }

  return {
    createManager,
    snapshotSignature
  };
});
