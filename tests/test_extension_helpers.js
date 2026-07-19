const assert = require("assert");

global.innerWidth = 1000;
global.innerHeight = 800;
global.outerWidth = 1200;
global.outerHeight = 950;
global.screenX = 50;
global.screenY = 80;
global.scrollX = 10;
global.scrollY = 200;
global.devicePixelRatio = 1;
global.visualViewport = { width: 1000, height: 800, scale: 1 };
global.location = {
  origin: "https://example.test",
  pathname: "/page",
  search: "",
  href: "https://example.test/page"
};
global.document = {
  title: "Test Page",
  documentElement: { scrollWidth: 1000, scrollHeight: 2400 },
  body: { scrollWidth: 1000, scrollHeight: 2400 }
};
const memoryStorage = {};
global.localStorage = {
  getItem: (key) => memoryStorage[key] || null,
  setItem: (key, value) => {
    memoryStorage[key] = String(value);
  },
  removeItem: (key) => {
    delete memoryStorage[key];
  }
};

const mapper = require("../chrome-extension/content/coordinate-mapper.js");
const snapshots = require("../chrome-extension/content/aoi-snapshot-manager.js");
const matcher = require("../chrome-extension/content/aoi-matcher.js");
const exposure = require("../chrome-extension/content/viewport-exposure-tracker.js");
global.EyeGazeViewportExposureTracker = exposure;
const metrics = require("../chrome-extension/libs/metrics-engine.js");
const sessionStore = require("../chrome-extension/libs/session-store.js");

function approx(actual, expected, tolerance = 0.001) {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} not within ${tolerance} of ${expected}`);
}

function testAffineMapping() {
  const points = [
    { screen_x: 10, screen_y: 20, viewport_x: 21, viewport_y: 24 },
    { screen_x: 110, screen_y: 20, viewport_x: 131, viewport_y: 24 },
    { screen_x: 10, screen_y: 120, viewport_x: 21, viewport_y: 144 },
    { screen_x: 110, screen_y: 120, viewport_x: 131, viewport_y: 144 },
    { screen_x: 60, screen_y: 70, viewport_x: 76, viewport_y: 84 }
  ];
  const fit = mapper.fitAffineMapping(points, mapper.getLayoutMetadata(1));
  const mapped = fit.transform;
  approx(mapped.a, 1.1);
  approx(mapped.e, 1.2);
  approx(mapped.c, 10);
  approx(mapped.f, 0);
  assert.equal(fit.quality.status, "good");
}

function testPoorMappingRejected() {
  const points = [
    { screen_x: 100, screen_y: 100, viewport_x: -7.79, viewport_y: 78.79 },
    { screen_x: 640, screen_y: 100, viewport_x: 765, viewport_y: -72 },
    { screen_x: 1180, screen_y: 100, viewport_x: 1538, viewport_y: -223 },
    { screen_x: 100, screen_y: 500, viewport_x: -301, viewport_y: 1143 },
    { screen_x: 640, screen_y: 500, viewport_x: 472, viewport_y: 992 },
    { screen_x: 1180, screen_y: 500, viewport_x: 1244, viewport_y: 841 }
  ];
  const fit = mapper.fitAffineMapping(points, mapper.getLayoutMetadata(1));
  assert.equal(fit.quality.status, "poor");
  assert.equal(fit.quality.geometry_valid, false);
  assert.throws(() => mapper.setAffineMapping(points), /Mapping rejected/);
}

function testSampleNormalizationAndStaleDetection() {
  const points = mapper.getMappingTargets(1000, 800).map((target) => ({
    screen_x: target.x,
    screen_y: target.y,
    viewport_x: target.x,
    viewport_y: target.y,
    sample_count: 15
  }));
  mapper.setAffineMapping(points);
  const sample = mapper.mapGazeSample({
    timestamp: 123,
    x_px: 400,
    y_px: 300,
    quality: 0.9,
    face_detected: true
  }, { aoiSnapshotId: "snapshot_001" });
  assert.equal(sample.screen_x, 400);
  assert.equal(sample.viewport_x, 400);
  assert.equal(sample.document_x, 410);
  assert.equal(sample.document_y, 500);
  assert.equal(sample.aoi_snapshot_id, "snapshot_001");
  global.innerWidth = 900;
  assert.equal(mapper.getMappingMetadata().stale, true);
  global.innerWidth = 1000;
}

function testSnapshotDuplicateAndMatching() {
  global.EyeGazeAoiDetector = {
    detectAOIs: () => [{
      id: "aoi_button",
      label: "Buy",
      type: "button",
      role: "button",
      selector: "button",
      document_rect: { x: 100, y: 300, width: 100, height: 50 },
      viewport_rect: { x: 90, y: 100, width: 100, height: 50 },
      is_fixed_or_sticky: false,
      is_cta: true
    }]
  };
  const manager = snapshots.createManager();
  const first = manager.createSnapshot("start");
  const second = manager.createSnapshot("duplicate");
  assert.equal(first.id, second.id);
  assert.equal(manager.getSnapshots().length, 1);
  const hit = matcher.matchSampleToSnapshot({
    id: "sample_1",
    timestamp: 1,
    document_x: 120,
    document_y: 320,
    viewport_x: 110,
    viewport_y: 120,
    aoi_snapshot_id: first.id
  }, first);
  assert.equal(hit.aoi_id, "aoi_button");
}

function testSpecificAndAmbiguousAoiMatching() {
  const snapshot = {
    id: "snapshot_rank",
    aois: [
      { id: "main", label: "Main", type: "section", role: "main", dom_depth: 2, document_rect: { x: 0, y: 0, width: 1000, height: 800 } },
      { id: "form", label: "Login", type: "form", role: "form", dom_depth: 4, document_rect: { x: 100, y: 100, width: 500, height: 400 } },
      { id: "button", label: "Sign in", type: "button", role: "button", dom_depth: 6, document_rect: { x: 200, y: 200, width: 120, height: 40 }, is_cta: true }
    ]
  };
  const hit = matcher.matchSampleToSnapshot({ id: "s", timestamp: 1, document_x: 250, document_y: 220, viewport_x: 250, viewport_y: 220 }, snapshot);
  assert.equal(hit.primary_aoi_id, "button");
  assert.deepEqual(hit.aoi_path, ["button", "form", "main"]);

  snapshot.aois.push({ id: "button2", label: "Continue", type: "button", role: "button", dom_depth: 6, document_rect: { x: 325, y: 200, width: 120, height: 40 }, is_cta: true });
  const ambiguous = matcher.matchSampleToSnapshot({ id: "s2", timestamp: 2, document_x: 322, document_y: 220, viewport_x: 322, viewport_y: 220, attribution_radius_px: 10 }, snapshot);
  assert.equal(ambiguous.attribution_status, "ambiguous");
}

function testEligibilityAndPrivacy() {
  const points = mapper.getMappingTargets(1000, 800).map((target) => ({
    screen_x: target.x, screen_y: target.y, viewport_x: target.x, viewport_y: target.y, sample_count: 20
  }));
  mapper.setAffineMapping(points);
  const outside = mapper.mapGazeSample({ timestamp: 3, x_px: -20, y_px: 900, quality: 0.9, face_detected: true }, { scrollState: "active", sampleGapMs: 250 });
  assert.equal(outside.analysis_eligible, false);
  assert.ok(outside.invalid_reasons.includes("outside_viewport"));
  assert.ok(outside.invalid_reasons.includes("scroll_active"));
  assert.ok(outside.invalid_reasons.includes("sample_gap"));

  const sanitized = sessionStore.sanitizeReport({
    session: { session_id: "privacy", url: "https://example.test/page?q=hello&utm_source=x&token=secret" },
    samples: [{ aoi_label: "Account user@example.com", url: "https://example.test/page?q=hello&token=secret" }],
    viewport_samples: [{ id: "duplicate" }]
  });
  assert.equal(sanitized.report_schema_version, 2);
  assert.equal("viewport_samples" in sanitized, false);
  assert.match(sanitized.samples[0].aoi_label, /redacted-email/);
  assert.doesNotMatch(sanitized.samples[0].url, /token|utm_source/);
  assert.equal(sanitized.privacy.redactions.email_addresses, 1);

  const legacy = sessionStore.adaptReport({ viewport_samples: [{ id: "old" }] });
  assert.equal(legacy.report_schema_version, 1);
  assert.equal(legacy.samples[0].id, "old");
}

function testExposureAndMetrics() {
  const report = {
    session: { started_at: 1000, page_height: 2000 },
    started_at: 1000,
    samples: [
      { timestamp: 1100, document_x: 20, document_y: 120, viewport_x: 20, viewport_y: 120, quality: 0.9, face_detected: true, in_viewport: true, aoi_id: "hero" },
      { timestamp: 1133, document_x: 20, document_y: 130, viewport_x: 20, viewport_y: 130, quality: 0.9, face_detected: true, in_viewport: true, aoi_id: "hero" }
    ],
    viewport_exposures: [
      { timestamp: 1000, visible_document_rect: { x: 0, y: 0, width: 1000, height: 500 }, scroll_y: 0, viewport_height: 500 },
      { timestamp: 2500, visible_document_rect: { x: 0, y: 500, width: 1000, height: 500 }, scroll_y: 500, viewport_height: 500 }
    ],
    aoi_snapshots: [{
      id: "snapshot_001",
      document_height: 2000,
      aois: [
        { id: "hero", label: "Hero", type: "section", selector: "[data-section=hero]", document_rect: { x: 0, y: 0, width: 1000, height: 400 } },
        { id: "cta", label: "CTA", type: "button", selector: "button", is_cta: true, document_rect: { x: 600, y: 100, width: 100, height: 50 } }
      ]
    }],
    fixations: [{
      id: "fix_001",
      aoi_id: "hero",
      aoi_label: "Hero",
      start_time: 1100,
      duration_ms: 180,
      centroid_document_x: 20,
      centroid_document_y: 125,
      centroid_viewport_x: 20,
      centroid_viewport_y: 125
    }]
  };
  const result = metrics.calculateMetrics(report);
  const hero = result.aoi_metrics.find((row) => row.aoi_id === "hero");
  const cta = result.aoi_metrics.find((row) => row.aoi_id === "cta");
  assert.equal(hero.status, "noticed");
  assert.equal(cta.status, "ignored");
  assert.ok(result.heatmap.bins.length > 0);
  assert.ok(result.vertical_attention_bands.length > 0);
}

testAffineMapping();
testPoorMappingRejected();
testSampleNormalizationAndStaleDetection();
testSnapshotDuplicateAndMatching();
testSpecificAndAmbiguousAoiMatching();
testEligibilityAndPrivacy();
testExposureAndMetrics();

console.log("extension helper tests ok");
