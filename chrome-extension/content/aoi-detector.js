(function (root, factory) {
  const api = factory(root);
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (root && root.window) root.window.EyeGazeAoiDetector = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function (root) {
  const CTA_PATTERN = /\b(cta|submit|checkout|buy|signup|sign-up|login|contact|subscribe|cart|trial|demo|start|continue|next|pay|order)\b/i;
  const SELECTOR_TARGETS = [
    "[data-aoi]",
    "[data-section]",
    "button",
    "a[href]",
    "input",
    "textarea",
    "select",
    "form",
    "header",
    "nav",
    "main",
    "section",
    "article",
    "footer",
    "h1",
    "h2",
    "h3",
    "[role='button']",
    "[role='link']",
    "[role='menuitem']",
    "[aria-label]"
  ];

  function win() {
    return root.window || root;
  }

  function cssEscape(value) {
    const w = win();
    if (w.CSS?.escape) return w.CSS.escape(value);
    return String(value).replace(/[^a-zA-Z0-9_-]/g, "\\$&");
  }

  function selectorFor(element) {
    if (element.id) return `#${cssEscape(element.id)}`;
    const parts = [];
    let node = element;
    while (node && node.nodeType === 1 && parts.length < 4) {
      let part = node.tagName.toLowerCase();
      if (node.classList?.length) {
        part += `.${[...node.classList].slice(0, 2).map(cssEscape).join(".")}`;
      }
      const parent = node.parentElement;
      if (parent) {
        const siblings = [...parent.children].filter((child) => child.tagName === node.tagName);
        if (siblings.length > 1) part += `:nth-of-type(${siblings.indexOf(node) + 1})`;
      }
      parts.unshift(part);
      node = parent;
    }
    return parts.join(" > ");
  }

  function safeVisibleText(element) {
    const tag = element.tagName?.toLowerCase();
    if (!["button", "a"].includes(tag) && !["button", "link"].includes(element.getAttribute("role"))) {
      return "";
    }
    return element.innerText || element.textContent || "";
  }

  function labelFor(element) {
    const tag = element.tagName?.toLowerCase();
    const associatedLabel = element.id ? win().document?.querySelector?.(`label[for="${CSS.escape(element.id)}"]`)?.textContent : "";
    const label = element.getAttribute("data-aoi-label")
      || element.getAttribute("data-aoi")
      || element.getAttribute("aria-label")
      || associatedLabel
      || element.getAttribute("data-section")
      || element.getAttribute("title")
      || element.getAttribute("placeholder")
      || safeVisibleText(element)
      || element.querySelector?.("img[alt]")?.getAttribute("alt")
      || "";
    const cleaned = String(label).replace(/\s+/g, " ").trim().slice(0, 80);
    return ["a", "div", "input", "form"].includes(cleaned.toLowerCase()) || cleaned.toLowerCase() === tag ? "" : cleaned;
  }

  function typeFor(element) {
    if (element.hasAttribute("data-section")) return "section";
    if (element.hasAttribute("data-aoi")) return "custom";
    const tag = element.tagName.toLowerCase();
    if (["header", "nav", "main", "section", "article", "footer"].includes(tag)) return "section";
    if (tag === "button" || element.getAttribute("role") === "button") return "button";
    if (tag === "a" || element.getAttribute("role") === "link") return "link";
    if (["input", "textarea", "select", "form"].includes(tag)) return "form";
    return "content";
  }

  function roleFor(element) {
    return element.getAttribute("role") || element.tagName.toLowerCase();
  }

  function rectFromClientRect(rect) {
    const w = win();
    const viewportRect = {
      x: rect.left,
      y: rect.top,
      width: rect.width,
      height: rect.height
    };
    return {
      viewport_rect: viewportRect,
      document_rect: {
        x: rect.left + (w.scrollX || 0),
        y: rect.top + (w.scrollY || 0),
        width: rect.width,
        height: rect.height
      }
    };
  }

  function primaryRectFor(element) {
    const rects = [...element.getClientRects()].filter((rect) => rect.width > 0 && rect.height > 0);
    if (!rects.length) return null;
    const best = rects.reduce((largest, rect) => (
      rect.width * rect.height > largest.width * largest.height ? rect : largest
    ), rects[0]);
    return rectFromClientRect(best);
  }

  function isVisible(element) {
    const w = win();
    const style = w.getComputedStyle(element);
    const rect = element.getBoundingClientRect();
    return style.display !== "none"
      && style.visibility !== "hidden"
      && Number(style.opacity) !== 0
      && rect.width > 0
      && rect.height > 0;
  }

  function isFixedOrSticky(element) {
    const w = win();
    let node = element;
    while (node && node.nodeType === 1) {
      const position = w.getComputedStyle(node).position;
      if (position === "fixed" || position === "sticky") return true;
      node = node.parentElement;
    }
    return false;
  }

  function isCta(element, label) {
    const classId = `${element.className || ""} ${element.id || ""} ${element.getAttribute("data-aoi") || ""}`;
    return CTA_PATTERN.test(label) || CTA_PATTERN.test(classId);
  }

  function stableId(element, index, label) {
    const source = `${selectorFor(element)}|${label}|${index}`;
    let hash = 0;
    for (let i = 0; i < source.length; i += 1) {
      hash = ((hash << 5) - hash + source.charCodeAt(i)) | 0;
    }
    return `aoi_${Math.abs(hash).toString(36)}`;
  }

  function shouldIncludeContainer(element, rect) {
    if (element.hasAttribute("data-section") || element.hasAttribute("data-aoi")) return true;
    const tag = element.tagName.toLowerCase();
    if (!["header", "nav", "main", "section", "article", "footer"].includes(tag)) return true;
    const viewportArea = Math.max(1, (win().innerWidth || 1) * (win().innerHeight || 1));
    return rect.width * rect.height >= viewportArea * 0.04;
  }

  function detectAOIs() {
    const w = win();
    const doc = w.document;
    if (!doc?.querySelectorAll) return [];
    const elements = [...doc.querySelectorAll(SELECTOR_TARGETS.join(","))];
    const seen = new Set();
    const aois = [];
    const capturedAt = Date.now();

    elements.forEach((element, index) => {
      if (seen.has(element) || !isVisible(element)) return;
      seen.add(element);
      const rect = primaryRectFor(element);
      if (!rect || !shouldIncludeContainer(element, rect.document_rect)) return;
      const label = labelFor(element);
      const role = roleFor(element);
      const type = typeFor(element);
      const aoi = {
        id: stableId(element, index, label),
        type,
        tag: element.tagName.toLowerCase(),
        role,
        selector: selectorFor(element),
        label,
        document_rect: rect.document_rect,
        viewport_rect: rect.viewport_rect,
        rects: [rect.document_rect],
        is_fixed_or_sticky: isFixedOrSticky(element),
        is_cta: isCta(element, label),
        captured_at: capturedAt,
        source: element.hasAttribute("data-aoi") || element.hasAttribute("data-section") ? "explicit" : "auto",
        dom_depth: selectorFor(element).split(" > ").length
      };
      aois.push(aoi);
    });

    return aois;
  }

  function pointInRect(x, y, rect) {
    return Boolean(rect)
      && x >= rect.x
      && x <= rect.x + rect.width
      && y >= rect.y
      && y <= rect.y + rect.height;
  }

  function findAoiAtDocumentPoint(aois, x, y) {
    return (aois || []).find((aoi) => pointInRect(x, y, aoi.document_rect || aoi.rects?.[0])) || null;
  }

  return {
    detectAOIs,
    findAoiAtDocumentPoint,
    pointInRect
  };
});
