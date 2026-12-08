import { NextRequest, NextResponse } from "next/server";

export const dynamic = "force-static";

const EMBED_SCRIPT = `/* Comment Protocol Embeddable Comments Loader v1 */
(function () {
  var script = document.currentScript;
  if (!script) {
    var scripts = document.getElementsByTagName("script");
    for (var i = scripts.length - 1; i >= 0; i--) {
      if ((scripts[i].getAttribute("src") || "").indexOf("/embed.js") !== -1) {
        script = scripts[i];
        break;
      }
    }
  }
  if (!script) return;

  var origin = "https://www.commentprotocol.com";
  try {
    var parsedSrc = new URL(script.src);
    if (parsedSrc.origin && /^https?:\\/\\//i.test(parsedSrc.origin)) {
      origin = parsedSrc.origin;
    }
  } catch (_) {}

  var mode = (script.getAttribute("data-mode") || "domain").toLowerCase();
  var theme = (script.getAttribute("data-theme") || "light").toLowerCase() === "dark" ? "dark" : "light";
  var rawHeight = parseInt(script.getAttribute("data-height") || "560", 10);
  var height = isFinite(rawHeight) && rawHeight >= 260 && rawHeight <= 3000 ? rawHeight : 560;
  var autoResize = (script.getAttribute("data-auto-resize") || "true").toLowerCase() !== "false";
  var targetSelector = script.getAttribute("data-target") || "";
  var embedId = "cp_" + Math.random().toString(36).slice(2, 10);

  var iframeSrc = "";
  if (mode === "protocol") {
    var pageUrl = (script.getAttribute("data-url") || window.location.href || "").trim();
    var appId = (script.getAttribute("data-app") || "topnews").trim();
    var qs = new URLSearchParams({
      url: pageUrl,
      appId: appId,
      theme: theme,
      embedId: embedId,
    });
    iframeSrc = origin + "/embed/protocol?" + qs.toString();
  } else {
    var domain = (script.getAttribute("data-domain") || window.location.hostname || "")
      .trim()
      .toLowerCase()
      .replace(/^https?:\\/\\//, "")
      .split("/")[0]
      .split(":")[0]
      .replace(/^www\\./, "");
    if (!domain) return;
    var domainQs = new URLSearchParams({
      theme: theme,
      embedId: embedId,
    });
    var filterUrl = (script.getAttribute("data-url") || "").trim();
    if (filterUrl === "auto" && window.location && window.location.href) {
      domainQs.set("url", window.location.href);
    } else if (filterUrl && /^https?:\\/\\//i.test(filterUrl)) {
      domainQs.set("url", filterUrl);
    }
    iframeSrc = origin + "/embed/" + encodeURIComponent(domain) + "?" + domainQs.toString();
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
  iframe.setAttribute("allow", "clipboard-write");

  var mount = targetSelector ? document.querySelector(targetSelector) : null;
  if (mount) {
    mount.appendChild(iframe);
  } else if (script.parentNode) {
    script.parentNode.insertBefore(iframe, script.nextSibling);
  }

  if (autoResize) {
    window.addEventListener("message", function (event) {
      if (event.origin !== origin) return;
      var data = event.data;
      if (!data || data.type !== "commentprotocol:resize") return;
      if (data.embedId && data.embedId !== embedId) return;
      var nextH = parseInt(data.height, 10);
      if (isFinite(nextH) && nextH >= 260 && nextH <= 4000) {
        iframe.style.height = nextH + "px";
      }
    });
  }
})();
`;

export async function GET(_req: NextRequest) {
  return new NextResponse(EMBED_SCRIPT, {
    status: 200,
    headers: {
      "Content-Type": "application/javascript; charset=utf-8",
      "Cache-Control": "public, max-age=300, stale-while-revalidate=600",
      "Access-Control-Allow-Origin": "*",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
