(function (root, factory) {
  const api = factory(root);
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (root && root.window) root.window.EyeGazeAoiMatcher = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  function pointInRect(x, y, rect) {
    return Boolean(rect)
      && x >= rect.x
      && x <= rect.x + rect.width
      && y >= rect.y
      && y <= rect.y + rect.height;
  }

  function expandedPointInRect(x, y, rect, radius = 0) {
    return Boolean(rect)
      && x >= rect.x - radius
      && x <= rect.x + rect.width + radius
      && y >= rect.y - radius
      && y <= rect.y + rect.height + radius;
  }

  function aoiArea(aoi) {
    const rect = aoi.document_rect || aoi.viewport_rect;
    return Math.max(1, Number(rect?.width || 0) * Number(rect?.height || 0));
  }

  function rankAoi(aoi) {
    const interactive = ["button", "link", "input", "select", "textarea", "a"].includes(aoi.role)
      || ["button", "link"].includes(aoi.type);
    const fallback = ["main", "section", "article", "header", "footer", "nav", "form"].includes(aoi.role)
      || aoi.type === "section";
    let score = 0;
    if (aoi.source === "explicit") score += 100;
    if (aoi.is_cta) score += 90;
    if (interactive) score += 70;
    score += Math.min(40, Number(aoi.dom_depth || 0) * 2);
    score += Math.max(0, 30 - Math.log10(aoiArea(aoi)) * 5);
    if (fallback) score -= 50;
    if (!aoi.label) score -= 15;
    return score;
  }

  function containsAoi(parent, child) {
    const a = parent?.document_rect;
    const b = child?.document_rect;
    return Boolean(a && b && parent.id !== child.id
      && b.x >= a.x && b.y >= a.y
      && b.x + b.width <= a.x + a.width
      && b.y + b.height <= a.y + a.height);
  }

  function matchSampleToSnapshot(sample, snapshot) {
    if (!sample || !snapshot?.aois?.length) return null;
    const radius = Math.max(0, Number(sample.attribution_radius_px ?? sample.mapping_error_px ?? 0));
    const candidates = snapshot.aois.filter((aoi) => {
      if (aoi.is_fixed_or_sticky) {
        return expandedPointInRect(sample.viewport_x, sample.viewport_y, aoi.viewport_rect, radius);
      }
      return expandedPointInRect(sample.document_x, sample.document_y, aoi.document_rect, radius);
    }).map((aoi) => ({ aoi, score: rankAoi(aoi) }))
      .sort((left, right) => right.score - left.score || aoiArea(left.aoi) - aoiArea(right.aoi));
    if (!candidates.length) return null;
    const hit = candidates[0].aoi;
    const competing = candidates.filter((item) => item.aoi.id !== hit.id && Math.abs(item.score - candidates[0].score) <= 8);
    const ambiguous = competing.length > 0;
    const path = [hit, ...snapshot.aois
      .filter((aoi) => containsAoi(aoi, hit))
      .sort((left, right) => aoiArea(left) - aoiArea(right))];
    return {
      sample_id: sample.id,
      sample_timestamp: sample.timestamp,
      aoi_snapshot_id: snapshot.id,
      aoi_id: hit.id,
      label: hit.label,
      type: hit.type,
      role: hit.role,
      selector: hit.selector,
      is_cta: Boolean(hit.is_cta),
      is_fixed_or_sticky: Boolean(hit.is_fixed_or_sticky),
      primary_aoi_id: hit.id,
      primary_aoi_label: hit.label || hit.role || hit.type,
      aoi_path: path.map((aoi) => aoi.id),
      attribution_status: ambiguous ? "ambiguous" : "confident",
      candidate_aoi_ids: [hit, ...competing.map((item) => item.aoi)].map((aoi) => aoi.id),
      attribution_radius_px: radius
    };
  }

  function matchSampleToSnapshots(sample, snapshots) {
    const snapshot = (snapshots || []).find((item) => item.id === sample.aoi_snapshot_id)
      || (snapshots || []).at?.(-1)
      || (snapshots || [])[(snapshots || []).length - 1];
    return matchSampleToSnapshot(sample, snapshot);
  }

  return {
    matchSampleToSnapshot,
    matchSampleToSnapshots,
    rankAoi,
    pointInRect
  };
});
