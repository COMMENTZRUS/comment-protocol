(function () {
  var script = document.currentScript;
  if (!script) return;

  var DEFAULT_BASE = "https://www.commentprotocol.com";
  var ALLOWED_ORIGINS = [
    "https://www.commentprotocol.com",
    "https://commentprotocol.com",
  ];

  function resolveBase(raw) {
    if (!raw) return DEFAULT_BASE;
    try {
      var parsed = new URL(raw);
      var isLocalHttp =
        parsed.protocol === "http:" &&
        (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1");
      if (isLocalHttp) {
        return parsed.origin;
      }
      if (
        parsed.protocol === "https:" &&
        ALLOWED_ORIGINS.indexOf(parsed.origin) !== -1
      ) {
        return parsed.origin;
      }
    } catch {
      /* invalid URL; fall back to default origin */
    }
    return DEFAULT_BASE;
  }

  var target = script.getAttribute("data-target");
  var appId = script.getAttribute("data-app-id") || "topnews";
  var base = resolveBase(script.getAttribute("data-base"));
  if (!target) {
    console.warn("[Comment Protocol] embed.js: missing data-target");
    return;
  }

  var iframe = document.createElement("iframe");
  iframe.title = "Comment Protocol discussion";
  iframe.loading = "lazy";
  iframe.src =
    base +
    "/embed/protocol?appId=" +
    encodeURIComponent(appId) +
    "&targetUrl=" +
    encodeURIComponent(target);
  iframe.style.cssText =
    "width:100%;min-height:420px;border:0;border-radius:4px;background:#f6f6ef;";
  iframe.setAttribute(
    "sandbox",
    "allow-scripts allow-same-origin allow-forms allow-popups"
  );

  var mount = script.parentNode;
  if (mount) {
    mount.insertBefore(iframe, script.nextSibling);
  }
})();
