(function () {
  const state = {
    enabled: {
      gazePoint: true,
      heatmap: false,
      scanPath: false,
      aoiBoxes: true,
      confusion: false
    },
    root: null,
    canvas: null,
    ctx: null,
    lastSample: null,
    samples: [],
    fixations: [],
    aois: []
  };

  function ensureOverlay() {
    if (state.root) return;

    const host = document.createElement("div");
    host.id = "eye-gaze-ux-analyzer-overlay";
    host.style.position = "fixed";
    host.style.inset = "0";
    host.style.zIndex = "2147483647";
    host.style.pointerEvents = "none";

    const shadow = host.attachShadow({ mode: "open" });
    const style = document.createElement("style");
    style.textContent = `
      canvas { width: 100vw; height: 100vh; display: block; }
    `;
    const canvas = document.createElement("canvas");
    shadow.append(style, canvas);
    document.documentElement.append(host);

    state.root = host;
    state.canvas = canvas;
    state.ctx = canvas.getContext("2d");
    resize();
  }

  function resize() {
    if (!state.canvas) return;
    const dpr = window.devicePixelRatio || 1;
    state.canvas.width = Math.round(window.innerWidth * dpr);
    state.canvas.height = Math.round(window.innerHeight * dpr);
    state.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    render();
  }

  function clear() {
    if (!state.ctx) return;
    state.ctx.clearRect(0, 0, window.innerWidth, window.innerHeight);
  }

  function renderAoiBoxes() {
    if (!state.enabled.aoiBoxes) return;
    state.ctx.save();
    state.ctx.lineWidth = 1.5;
    state.ctx.font = "12px system-ui, sans-serif";
    state.aois.forEach((aoi) => {
      aoi.rects.forEach((rect) => {
        const x = rect.x - window.scrollX;
        const y = rect.y - window.scrollY;
        if (x + rect.width < 0 || y + rect.height < 0 || x > window.innerWidth || y > window.innerHeight) return;
        state.ctx.strokeStyle = aoi.is_cta ? "#ff9f1c" : "#38bdf8";
        state.ctx.fillStyle = aoi.is_cta ? "rgba(255,159,28,0.12)" : "rgba(56,189,248,0.10)";
        state.ctx.fillRect(x, y, rect.width, rect.height);
        state.ctx.strokeRect(x, y, rect.width, rect.height);
        state.ctx.fillStyle = aoi.is_cta ? "#ff9f1c" : "#38bdf8";
        state.ctx.fillText(aoi.label || aoi.role, x + 4, Math.max(12, y - 4));
      });
    });
    state.ctx.restore();
  }

  function renderHeatmap() {
    if (!state.enabled.heatmap) return;
    state.ctx.save();
    state.samples.slice(-600).forEach((sample) => {
      if (!sample.face_detected || sample.quality < 0.45) return;
      const gradient = state.ctx.createRadialGradient(
        sample.viewport_x,
        sample.viewport_y,
        0,
        sample.viewport_x,
        sample.viewport_y,
        52
      );
      gradient.addColorStop(0, "rgba(255, 59, 48, 0.22)");
      gradient.addColorStop(0.5, "rgba(255, 204, 0, 0.10)");
      gradient.addColorStop(1, "rgba(255, 204, 0, 0)");
      state.ctx.fillStyle = gradient;
      state.ctx.beginPath();
      state.ctx.arc(sample.viewport_x, sample.viewport_y, 52, 0, Math.PI * 2);
      state.ctx.fill();
    });
    state.ctx.restore();
  }

  function renderScanPath() {
    if (!state.enabled.scanPath) return;
    const points = state.fixations.length
      ? state.fixations.map((fixation) => ({ x: fixation.centroid_viewport_x, y: fixation.centroid_viewport_y }))
      : state.samples.slice(-80).map((sample) => ({ x: sample.viewport_x, y: sample.viewport_y }));

    state.ctx.save();
    state.ctx.strokeStyle = "rgba(34,197,94,0.85)";
    state.ctx.fillStyle = "#22c55e";
    state.ctx.lineWidth = 2;
    points.forEach((point, index) => {
      if (index > 0) {
        const prev = points[index - 1];
        state.ctx.beginPath();
        state.ctx.moveTo(prev.x, prev.y);
        state.ctx.lineTo(point.x, point.y);
        state.ctx.stroke();
      }
      state.ctx.beginPath();
      state.ctx.arc(point.x, point.y, 4, 0, Math.PI * 2);
      state.ctx.fill();
    });
    state.ctx.restore();
  }

  function renderGazePoint() {
    if (!state.enabled.gazePoint || !state.lastSample || !state.lastSample.face_detected) return;
    state.ctx.save();
    state.ctx.fillStyle = state.lastSample.quality >= 0.55 ? "#00ff88" : "#ffd84d";
    state.ctx.strokeStyle = "#ffffff";
    state.ctx.lineWidth = 2;
    state.ctx.beginPath();
    state.ctx.arc(state.lastSample.viewport_x, state.lastSample.viewport_y, 10, 0, Math.PI * 2);
    state.ctx.fill();
    state.ctx.stroke();
    state.ctx.restore();
  }

  function render() {
    ensureOverlay();
    clear();
    renderHeatmap();
    renderScanPath();
    renderAoiBoxes();
    renderGazePoint();
  }

  window.addEventListener("resize", resize, { passive: true });
  window.addEventListener("scroll", () => render(), { passive: true });

  window.EyeGazeOverlay = {
    setEnabled(key, enabled) {
      state.enabled[key] = Boolean(enabled);
      render();
    },
    updateSample(sample) {
      ensureOverlay();
      state.lastSample = sample;
      state.samples.push(sample);
      if (state.samples.length > 2000) state.samples.shift();
      render();
    },
    updateAOIs(aois) {
      ensureOverlay();
      state.aois = aois || [];
      render();
    },
    updateFixations(fixations) {
      state.fixations = fixations || [];
      render();
    }
  };
})();
