(function (root, factory) {
  const api = factory(root);
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (root) root.EyeGazeSessionStore = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function (root) {
  const DB_NAME = "eyeGazeUxAnalyzerSessions";
  const DB_VERSION = 1;
  const CHUNK_SIZE = 250;
  const STORES = ["sessions", "sample_chunks", "snapshots", "events", "fixations", "metrics", "summaries"];

  function requestResult(request) {
    return new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error("IndexedDB request failed."));
    });
  }

  function transactionDone(transaction) {
    return new Promise((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error || new Error("IndexedDB transaction failed."));
      transaction.onabort = () => reject(transaction.error || new Error("IndexedDB transaction aborted."));
    });
  }

  function openDatabase() {
    if (!root.indexedDB) return Promise.reject(new Error("IndexedDB is unavailable."));
    const request = root.indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      STORES.forEach((name) => {
        if (!db.objectStoreNames.contains(name)) db.createObjectStore(name, { keyPath: "id" });
      });
    };
    return requestResult(request);
  }

  function sanitizeUrl(value) {
    try {
      const url = new URL(value);
      const kept = new URLSearchParams();
      ["q", "query", "search", "page"].forEach((key) => {
        if (url.searchParams.has(key)) kept.set(key, url.searchParams.get(key));
      });
      url.search = kept.toString();
      url.hash = "";
      return url.toString();
    } catch (_error) {
      return value;
    }
  }

  function sanitizeText(value, counters) {
    let text = String(value);
    text = text.replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, () => {
      counters.email_addresses += 1;
      return "[redacted-email]";
    });
    text = text.replace(/(?:\+?\d[\d\s().-]{7,}\d)/g, () => {
      counters.phone_numbers += 1;
      return "[redacted-phone]";
    });
    return text;
  }

  function sanitizeReport(report) {
    const counters = { email_addresses: 0, phone_numbers: 0, account_identifiers: 0, urls_sanitized: 0 };
    const clone = JSON.parse(JSON.stringify(report || {}));
    delete clone.viewport_samples;
    const visit = (value, key = "") => {
      if (Array.isArray(value)) return value.map((item) => visit(item, key));
      if (value && typeof value === "object") {
        Object.keys(value).forEach((childKey) => {
          value[childKey] = visit(value[childKey], childKey);
        });
        return value;
      }
      if (typeof value !== "string") return value;
      if (["url", "page_url", "route_key"].includes(key)) {
        const sanitized = sanitizeUrl(value);
        if (sanitized !== value) counters.urls_sanitized += 1;
        return sanitizeText(sanitized, counters);
      }
      let sanitized = sanitizeText(value, counters);
      if (["label", "aoi_label", "primary_aoi_label", "target_label"].includes(key)) {
        sanitized = sanitized.replace(/\b(Google Account|Account|Profile)\s*:\s*[^([,;]+/gi, (_match, prefix) => {
          counters.account_identifiers += 1;
          return `${prefix}: [redacted-account]`;
        });
      }
      return sanitized;
    };
    const sanitized = visit(clone);
    const previousRedactions = sanitized.privacy?.redactions || {};
    Object.keys(counters).forEach((key) => {
      counters[key] += Number(previousRedactions[key] || 0);
    });
    sanitized.report_schema_version = 2;
    sanitized.privacy = {
      ...(sanitized.privacy || {}),
      local_only: true,
      redactions: counters
    };
    return sanitized;
  }

  function adaptReport(report) {
    if (!report) return null;
    if (!report.report_schema_version) {
      report.report_schema_version = 1;
      report.samples = report.samples || report.viewport_samples || [];
    }
    return report;
  }

  function chunks(items, kind, sessionId) {
    const result = [];
    for (let index = 0; index < (items || []).length; index += CHUNK_SIZE) {
      result.push({
        id: `${sessionId}:${kind}:${index / CHUNK_SIZE}`,
        session_id: sessionId,
        kind,
        index: index / CHUNK_SIZE,
        items: items.slice(index, index + CHUNK_SIZE)
      });
    }
    return result;
  }

  async function saveReport(inputReport) {
    const report = sanitizeReport(inputReport);
    const sessionId = report.session?.session_id || report.session_id;
    if (!sessionId) throw new Error("Cannot persist a report without a session ID.");
    const db = await openDatabase();
    const transaction = db.transaction(STORES, "readwrite");
    const metadata = { ...report };
    const samples = metadata.samples || [];
    const rawSamples = metadata.raw_gaze_samples || [];
    delete metadata.samples;
    delete metadata.raw_gaze_samples;
    delete metadata.aoi_snapshots;
    delete metadata.events;
    delete metadata.fixations;
    delete metadata.metrics;
    metadata.persistence_status = "complete";
    transaction.objectStore("sessions").put({ id: sessionId, report: metadata, updated_at: Date.now() });
    [...chunks(samples, "samples", sessionId), ...chunks(rawSamples, "raw", sessionId)]
      .forEach((chunk) => transaction.objectStore("sample_chunks").put(chunk));
    transaction.objectStore("snapshots").put({ id: sessionId, items: report.aoi_snapshots || [] });
    transaction.objectStore("events").put({ id: sessionId, items: report.events || [] });
    transaction.objectStore("fixations").put({ id: sessionId, items: report.fixations || [] });
    transaction.objectStore("metrics").put({ id: sessionId, value: report.metrics || {} });
    transaction.objectStore("summaries").put({
      id: sessionId,
      value: {
        session: report.session,
        mapping: report.mapping,
        metrics: report.metrics,
        privacy: report.privacy
      }
    });
    await transactionDone(transaction);
    db.close();
    return { session_id: sessionId, summary: (await getSummary(sessionId)) };
  }

  async function beginSession(sessionId, metadata = {}) {
    const db = await openDatabase();
    const transaction = db.transaction("sessions", "readwrite");
    transaction.objectStore("sessions").put({
      id: sessionId,
      report: { report_schema_version: 2, session_id: sessionId, ...metadata, persistence_status: "recording" },
      updated_at: Date.now()
    });
    await transactionDone(transaction);
    db.close();
  }

  async function appendSampleChunk(sessionId, kind, index, items) {
    if (!sessionId || !["samples", "raw"].includes(kind) || !Array.isArray(items)) {
      throw new Error("Invalid session sample chunk.");
    }
    const safeItems = kind === "samples" ? sanitizeReport({ samples: items }).samples : items;
    const db = await openDatabase();
    const transaction = db.transaction("sample_chunks", "readwrite");
    transaction.objectStore("sample_chunks").put({
      id: `${sessionId}:${kind}:${index}`,
      session_id: sessionId,
      kind,
      index,
      items: safeItems
    });
    await transactionDone(transaction);
    db.close();
  }

  async function getSessionSamples(sessionId) {
    const allChunks = (await getAll("sample_chunks"))
      .filter((chunk) => chunk.session_id === sessionId)
      .sort((a, b) => a.index - b.index);
    return {
      samples: allChunks.filter((chunk) => chunk.kind === "samples").flatMap((chunk) => chunk.items),
      raw_gaze_samples: allChunks.filter((chunk) => chunk.kind === "raw").flatMap((chunk) => chunk.items)
    };
  }

  async function getAll(storeName) {
    const db = await openDatabase();
    const result = await requestResult(db.transaction(storeName, "readonly").objectStore(storeName).getAll());
    db.close();
    return result;
  }

  async function getRecord(storeName, id) {
    const db = await openDatabase();
    const result = await requestResult(db.transaction(storeName, "readonly").objectStore(storeName).get(id));
    db.close();
    return result;
  }

  async function getReport(sessionId) {
    const session = await getRecord("sessions", sessionId);
    if (!session) return null;
    const allChunks = (await getAll("sample_chunks"))
      .filter((chunk) => chunk.session_id === sessionId)
      .sort((a, b) => a.index - b.index);
    const [snapshots, events, fixations, metrics] = await Promise.all([
      getRecord("snapshots", sessionId), getRecord("events", sessionId),
      getRecord("fixations", sessionId), getRecord("metrics", sessionId)
    ]);
    return adaptReport({
      ...session.report,
      samples: allChunks.filter((chunk) => chunk.kind === "samples").flatMap((chunk) => chunk.items),
      raw_gaze_samples: allChunks.filter((chunk) => chunk.kind === "raw").flatMap((chunk) => chunk.items),
      aoi_snapshots: snapshots?.items || [],
      events: events?.items || [],
      fixations: fixations?.items || [],
      metrics: metrics?.value || {}
    });
  }

  async function getSummary(sessionId) {
    return (await getRecord("summaries", sessionId))?.value || null;
  }

  async function markInterruptedSessions() {
    const db = await openDatabase();
    const transaction = db.transaction("sessions", "readwrite");
    const store = transaction.objectStore("sessions");
    const records = await requestResult(store.getAll());
    records.filter((record) => record.report?.persistence_status === "recording").forEach((record) => {
      record.report.persistence_status = "interrupted";
      store.put(record);
    });
    await transactionDone(transaction);
    db.close();
  }

  async function deleteAll() {
    const db = await openDatabase();
    const transaction = db.transaction(STORES, "readwrite");
    STORES.forEach((name) => transaction.objectStore(name).clear());
    await transactionDone(transaction);
    db.close();
  }

  return {
    appendSampleChunk,
    adaptReport,
    beginSession,
    deleteAll,
    getReport,
    getSessionSamples,
    getSummary,
    markInterruptedSessions,
    sanitizeReport,
    saveReport
  };
});
