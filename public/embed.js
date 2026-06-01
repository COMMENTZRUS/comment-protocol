(function () {
  var script = document.currentScript;
  if (!script) return;

  var target = script.getAttribute("data-target");
  var appId = script.getAttribute("data-app-id") || "topnews";
  var base = script.getAttribute("data-base") || "https://www.commentprotocol.com";
  if (!target) {
    console.warn("[Comment Protocol] embed.js: missing data-target");
    return;
  }

  var iframe = document.createElement("iframe");
  iframe.title = "Comment Protocol discussion";
  iframe.loading = "lazy";
  iframe.src =
    base.replace(/\/$/, "") +
    "/embed/protocol?appId=" +
    encodeURIComponent(appId) +
    "&targetUrl=" +
    encodeURIComponent(target);
  iframe.style.cssText =
    "width:100%;min-height:420px;border:0;border-radius:4px;background:#f6f6ef;";
  iframe.setAttribute("allow", "clipboard-write");

  var mount = script.parentNode;
  if (mount) {
    mount.insertBefore(iframe, script.nextSibling);
  }
})();
