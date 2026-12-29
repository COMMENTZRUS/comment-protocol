/* Comment Protocol Embeddable Comments Loader v1 */
(function () {
  var script = document.currentScript;
  if (!script) {
    var scripts = document.getElementsByTagName("script");
    for (var i = scripts.length - 1; i >= 0; i--) {
      if (
        (scripts[i].getAttribute("src") || "").indexOf("/embed.js") !== -1 &&
        scripts[i].getAttribute("data-cp-mounted") !== "1"
      ) {
        script = scripts[i];
        break;
      }
    }
  }
  if (!script) return;
  if (script.getAttribute("data-cp-mounted") === "1") return;
  script.setAttribute("data-cp-mounted", "1");

  var DEFAULT_ORIGIN = "https://www.commentprotocol.com";
  var ALLOWED_ORIGINS = [
    "https://www.commentprotocol.com",
    "https://commentprotocol.com",
  ];

  function resolveOrigin(raw) {
    if (!raw) return null;
    try {
      var parsed = new URL(raw);
      var pageHost = (
        (window.location && window.location.hostname) ||
        ""
      ).toLowerCase();
      var isPageLocal = pageHost === "localhost" || pageHost === "127.0.0.1";
      var isLocalHttp =
        isPageLocal &&
        parsed.protocol === "http:" &&
        (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1");
      if (isLocalHttp) return parsed.origin;
      if (
        parsed.protocol === "https:" &&
        ALLOWED_ORIGINS.indexOf(parsed.origin) !== -1
      ) {
        return parsed.origin === "https://commentprotocol.com"
          ? DEFAULT_ORIGIN
          : parsed.origin;
      }
    } catch (_) {}
    return null;
  }

  function generateEmbedId() {
    try {
      if (
        window.crypto &&
        typeof window.crypto.getRandomValues === "function"
      ) {
        var bytes = new Uint8Array(8);
        window.crypto.getRandomValues(bytes);
        var hex = "";
        for (var j = 0; j < bytes.length; j++) {
          hex += (bytes[j] < 16 ? "0" : "") + bytes[j].toString(16);
        }
        return "cp_" + hex;
      }
    } catch (_) {}
    var fallback = (
      Math.random().toString(16).slice(2) +
      Math.random().toString(16).slice(2) +
      "0000000000000000"
    ).slice(0, 16);
    return "cp_" + fallback;
  }

  var baseOrigin =
    resolveOrigin(script.getAttribute("data-base")) ||
    resolveOrigin(script.src) ||
    DEFAULT_ORIGIN;

  // Backwards-compatibility: legacy embeds passed data-target="https://..." + data-app-id="..."
  var rawTargetAttr = (script.getAttribute("data-target") || "").trim();
  var isLegacyTargetUrl = /^https?:\/\//i.test(rawTargetAttr);

  var mode = (
    script.getAttribute("data-mode") ||
    (isLegacyTargetUrl ? "protocol" : "domain")
  ).toLowerCase();
  var theme =
    (script.getAttribute("data-theme") || "light").toLowerCase() === "dark"
      ? "dark"
      : "light";
  var rawHeight = parseInt(script.getAttribute("data-height") || "560", 10);
  var height =
    isFinite(rawHeight) && rawHeight >= 260 && rawHeight <= 3000
      ? rawHeight
      : 560;
  var autoResize =
    (script.getAttribute("data-auto-resize") || "true").toLowerCase() !==
    "false";
  var mountSelector = isLegacyTargetUrl ? "" : rawTargetAttr;
  // Kept strictly in host memory and sent via postMessage (never in iframe query string)
  // so every embedded site shares the same ISR/CDN-cached /embed/* URL.
  var embedId = generateEmbedId();

  var iframeSrc = "";
  if (mode === "protocol") {
    var pageUrl = (
      script.getAttribute("data-url") ||
      (isLegacyTargetUrl ? rawTargetAttr : "") ||
      window.location.href ||
      ""
    ).trim();
    var appId = (
      script.getAttribute("data-app") ||
      script.getAttribute("data-app-id") ||
      "commentprotocol"
    ).trim();
    var qs = new URLSearchParams({
      url: pageUrl,
      appId: appId,
    });
    if (theme === "dark") {
      qs.set("theme", "dark");
    }
    iframeSrc = baseOrigin + "/embed/protocol?" + qs.toString();
  } else {
    var domain = (
      script.getAttribute("data-domain") ||
      window.location.hostname ||
      ""
    )
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\//, "")
      .split("/")[0]
      .split(":")[0]
      .replace(/^www\./, "");
    if (!domain) return;
    var domainQs = new URLSearchParams();
    if (theme === "dark") {
      domainQs.set("theme", "dark");
    }
    var filterUrl = (script.getAttribute("data-url") || "").trim();
    if (filterUrl === "auto" && window.location && window.location.href) {
      domainQs.set("url", window.location.href);
    } else if (filterUrl && /^https?:\/\//i.test(filterUrl)) {
      domainQs.set("url", filterUrl);
    }
    var domainQsStr = domainQs.toString();
    iframeSrc =
      baseOrigin +
      "/embed/" +
      encodeURIComponent(domain) +
      (domainQsStr ? "?" + domainQsStr : "");
  }

  var iframe = document.createElement("iframe");
  iframe.src = iframeSrc;
  iframe.title = "Comment Protocol Discussion";
  iframe.loading = "lazy";
  iframe.style.width = "100%";
  iframe.style.minHeight = height + "px";
  iframe.style.height = height + "px";
  iframe.style.border = "0";
  iframe.style.display = "block";
  iframe.style.background = "transparent";

  function sendInit() {
    try {
      if (iframe.contentWindow) {
        iframe.contentWindow.postMessage(
          { type: "commentprotocol:init", embedId: embedId, theme: theme },
          baseOrigin
        );
      }
    } catch (_) {}
  }

  if (autoResize) {
    iframe.addEventListener("load", sendInit);
    window.addEventListener("message", function (event) {
      if (event.origin !== baseOrigin) return;
      if (event.source !== iframe.contentWindow) return;
      var data = event.data;
      if (!data || typeof data !== "object") return;
      if (data.type === "commentprotocol:ready") {
        sendInit();
        return;
      }
      if (data.type !== "commentprotocol:resize") return;
      if (data.embedId !== embedId) return;
      var nextH = parseInt(data.height, 10);
      if (isFinite(nextH) && nextH >= 260 && nextH <= 4000) {
        iframe.style.height = nextH + "px";
      }
    });
  }

  var mount = null;
  if (mountSelector) {
    try {
      mount = document.querySelector(mountSelector);
    } catch (_) {
      mount = null;
    }
  }
  if (mount) {
    mount.appendChild(iframe);
  } else if (script.parentNode) {
    script.parentNode.insertBefore(iframe, script.nextSibling);
  }
})();
