/* Fair Trade Data Protocol (FTDP) Auto-Capture & Compliance Proof Browser Snippet v1.7.0 (MIT) */
(function (global) {
  var SNIPPET_VERSION = "1.7.0";
  var BLOCKED_FIELD_RE = /pass(word|wd)?|pwd|secret|token|csrf|cvv|cvc|ccnum|card|cc[-_]|pan|exp(ir)?|pin|otp|2fa|mfa|session|api.?key|auth|bearer|user.?id|user.?name|iban|routing|ssn|social.?sec|private.?key|mnemonic|seed.?phrase|recovery|bank.?account/i;
  var BLOCKED_AUTOCOMPLETE_RE = /^(?:cc-|current-password|new-password|one-time-code|username)/i;
  var PII_FIELD_RE = /email|e-mail|phone|mobile|tel|first.?name|last.?name|full.?name|^name$|address|street|city|zip|postal|dob|birth/i;
  var BLOCKED_COOKIE_RE = /sess|token|jwt|auth|csrf|xsrf|sid|passwd|pass|pwd|secret|key|oauth|login|sso|privy|email|phone|ssn|card|cvv|stripe|paypal|checkout|cart|user.?id|account|uid|access|refresh|remember|admin|role|wallet/i;
  var API_KEY_VALUE_RE = /\b(?:sk-proj-[A-Za-z0-9_-]{12,}|sk-ant-[A-Za-z0-9_-]{12,}|sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|xox[bp]-[0-9A-Za-z-]{16,}|[srp]k_(?:live|test)_[0-9A-Za-z]{12,}|ftdp_(?:agt|ctx|sync)_[A-Za-z0-9_-]{8,}|whsec_[A-Za-z0-9]{12,}|shpat_[A-Za-z0-9]{16,}|SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}|hf_[A-Za-z0-9]{20,}|gsk_[A-Za-z0-9]{20,}|ya29\.[0-9A-Za-z_-]{20,})/g;
  var JWT_VALUE_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]{8,})?/g;
  var IPV4_VALUE_RE = /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g;
  var IPV6_VALUE_RE = /(^|[^0-9a-fA-F:])(?:(?:[0-9a-fA-F]{1,4}:){7}[0-9a-fA-F]{1,4}|(?:[0-9a-fA-F]{1,4}:){1,7}:|(?:[0-9a-fA-F]{1,4}:){1,6}:[0-9a-fA-F]{1,4}|(?:[0-9a-fA-F]{1,4}:){1,5}(?::[0-9a-fA-F]{1,4}){1,2}|(?:[0-9a-fA-F]{1,4}:){1,4}(?::[0-9a-fA-F]{1,4}){1,3}|(?:[0-9a-fA-F]{1,4}:){1,3}(?::[0-9a-fA-F]{1,4}){1,4}|(?:[0-9a-fA-F]{1,4}:){1,2}(?::[0-9a-fA-F]{1,4}){1,5}|[0-9a-fA-F]{1,4}:(?::[0-9a-fA-F]{1,4}){1,6}|::(?:[fF]{4}(?::0{1,4})?:)?(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)|::(?:[0-9a-fA-F]{1,4}:){0,6}[0-9a-fA-F]{1,4})(?=$|[^0-9a-fA-F:])/g;
  var FORBIDDEN_OBJ_KEYS = { "__proto__": true, "constructor": true, "prototype": true };
  function isSafeObjectKey(k) {
    return typeof k === "string" && k.length > 0 && !Object.prototype.hasOwnProperty.call(FORBIDDEN_OBJ_KEYS, k);
  }
  var PRIOR_UTM_COOKIE_RE = /^(?:ftdp_)?(utm_source|utm_medium|utm_campaign|utm_term|utm_content|ref|referrer|initial_referrer|landing_source)$/i;
  var SAFE_PREF_COOKIE_RE = /^(preferred_topic|preferred_category|favorite_topic|category|section|interests|topics|theme|lang|locale|currency)$/i;
  var SEARCH_FIELD_RE = /^(q|query|search|s|keyword|keywords|search_query|term)$/i;

  var EMAIL_VALUE_RE = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
  var CARD_VALUE_RE = /(?:\d[ -]*?){13,19}/g;
  var SSN_VALUE_RE = /\b\d{3}[-\s]?\d{2}[-\s]?\d{4}\b/g;
  var PHONE_VALUE_RE = /(?:\+?\d{1,3}[\s.-]?)?(?:\(\d{3}\)|\d{3})[\s.-]\d{3}[\s.-]\d{4}\b/g;
  var UNFORMATTED_PHONE_RE = /\b(?:\+?1)?\d{10}\b/g;

  function randomHex(byteCount) {
    var n = byteCount || 8;
    try {
      if (global.crypto && typeof global.crypto.getRandomValues === "function") {
        var bytes = new Uint8Array(n);
        global.crypto.getRandomValues(bytes);
        return Array.from(bytes).map(function (b) { return b.toString(16).padStart(2, "0"); }).join("");
      }
    } catch (_) {}
    var out = "";
    while (out.length < n * 2) out += Math.random().toString(16).slice(2);
    return out.slice(0, n * 2);
  }

  var GENERIC_PATH_SEGMENTS = {
    "": true, news: true, article: true, articles: true, story: true, stories: true,
    post: true, posts: true, page: true, pages: true, index: true, home: true,
    category: true, categories: true, tag: true, tags: true, section: true, sections: true,
    topic: true, topics: true, feed: true, feeds: true, latest: true, top: true,
    en: true, us: true, uk: true, www: true, amp: true, app: true, web: true,
    "index.html": true, "index.php": true
  };

  var SEARCH_HOST_RE = /(^|\.)(google\.|bing\.com|duckduckgo\.com|search\.yahoo\.com|yahoo\.com|baidu\.com|yandex\.|perplexity\.ai|kagi\.com|search\.brave\.com|ecosia\.org|startpage\.com)/i;
  var SOCIAL_HOST_RE = /(^|\.)(x\.com|twitter\.com|t\.co|reddit\.com|facebook\.com|fb\.com|m\.facebook\.com|instagram\.com|linkedin\.com|lnkd\.in|threads\.net|bsky\.app|mastodon\.|tiktok\.com|youtube\.com|youtu\.be|news\.ycombinator\.com|substack\.com|pinterest\.com|flipboard\.com)/i;

  function toHex(buf) {
    return "0x" + Array.from(new Uint8Array(buf)).map(function (b) {
      return b.toString(16).padStart(2, "0");
    }).join("");
  }

  async function sha256Hex(str) {
    var data = new TextEncoder().encode(str);
    var digest = await global.crypto.subtle.digest("SHA-256", data);
    return toHex(digest);
  }

  function sanitizeText(input, maxLen) {
    if (input === undefined || input === null) return "";
    var limit = typeof maxLen === "number" && maxLen > 0 ? maxLen : 120;
    var s = String(input)
      .replace(API_KEY_VALUE_RE, "[redacted-secret]")
      .replace(EMAIL_VALUE_RE, "[redacted-email]")
      .replace(JWT_VALUE_RE, "[redacted-token]")
      .replace(IPV4_VALUE_RE, "[redacted-ip]")
      .replace(IPV6_VALUE_RE, function (_m, pre) { return (pre || "") + "[redacted-ip]"; })
      .replace(SSN_VALUE_RE, "[redacted-ssn]")
      .replace(CARD_VALUE_RE, "[redacted-card]")
      .replace(PHONE_VALUE_RE, "[redacted-phone]")
      .replace(UNFORMATTED_PHONE_RE, "[redacted-phone]")
      .replace(/\s+/g, " ")
      .trim();
    return s.length > limit ? s.slice(0, limit) : s;
  }

  function sanitizeReferrer(rawRef) {
    if (!rawRef) return "";
    var s = String(rawRef).trim();
    try {
      if (typeof URL !== "undefined") {
        var u = new URL(s);
        if (u.protocol !== "http:" && u.protocol !== "https:") return "";
        return (u.origin + u.pathname).slice(0, 180);
      }
    } catch (_) {}
    return s.split("?")[0].split("#")[0].slice(0, 180);
  }

  function normalizeTopicSlug(raw) {
    if (!raw) return "";
    var cleaned = sanitizeText(raw, 64)
      .toLowerCase()
      .replace(/&/g, " and ")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48);
    if (!cleaned || GENERIC_PATH_SEGMENTS[cleaned]) return "";
    if (/^\d+$/.test(cleaned)) return "";
    if (/^redacted-/.test(cleaned)) return "";
    return cleaned;
  }

  function extractArticleContext(doc, loc) {
    var d = doc || (typeof document !== "undefined" ? document : null);
    var l = loc || (typeof location !== "undefined" ? location : null);
    var topics = [];
    var seen = {};
    var section = "";
    var contentType = "";
    var title = "";

    function pushTopic(raw) {
      var slug = normalizeTopicSlug(raw);
      if (slug && !seen[slug] && topics.length < 6) {
        seen[slug] = true;
        topics.push(slug);
      }
    }

    function getMeta(selector) {
      if (!d || typeof d.querySelector !== "function") return "";
      try {
        var el = d.querySelector(selector);
        return el && el.getAttribute ? (el.getAttribute("content") || "").trim() : "";
      } catch (_) {
        return "";
      }
    }

    if (d) {
      var metaSection =
        getMeta('meta[property="article:section"]') ||
        getMeta('meta[name="section"]') ||
        getMeta('meta[name="parsely-section"]') ||
        getMeta('meta[name="category"]');
      if (metaSection) {
        section = normalizeTopicSlug(metaSection);
        pushTopic(metaSection);
      }

      contentType = (getMeta('meta[property="og:type"]') || "").toLowerCase();
      title = getMeta('meta[property="og:title"]') || (typeof d.title === "string" ? d.title : "");

      // Parse JSON-LD NewsArticle / Article schemas if present
      if (typeof d.querySelectorAll === "function") {
        try {
          var ldScripts = d.querySelectorAll('script[type="application/ld+json"]');
          for (var i = 0; i < ldScripts.length; i++) {
            var rawJson = ldScripts[i] && ldScripts[i].textContent ? ldScripts[i].textContent.trim() : "";
            if (!rawJson) continue;
            var parsed = null;
            try { parsed = JSON.parse(rawJson); } catch (_) { continue; }
            var nodes = [];
            if (Array.isArray(parsed)) nodes = parsed;
            else if (parsed && Array.isArray(parsed["@graph"])) nodes = parsed["@graph"];
            else if (parsed && typeof parsed === "object") nodes = [parsed];

            for (var j = 0; j < nodes.length; j++) {
              var node = nodes[j];
              if (!node || typeof node !== "object") continue;
              var nodeType = String(node["@type"] || "").toLowerCase();
              if (nodeType.indexOf("article") !== -1 || nodeType.indexOf("news") !== -1 || nodeType.indexOf("blog") !== -1) {
                if (!contentType) contentType = "article";
                if (!title && typeof node.headline === "string") title = node.headline;
                if (typeof node.articleSection === "string") {
                  if (!section) section = normalizeTopicSlug(node.articleSection);
                  pushTopic(node.articleSection);
                } else if (Array.isArray(node.articleSection)) {
                  for (var sIdx = 0; sIdx < node.articleSection.length; sIdx++) {
                    if (!section) section = normalizeTopicSlug(node.articleSection[sIdx]);
                    pushTopic(node.articleSection[sIdx]);
                  }
                }
                if (typeof node.keywords === "string") {
                  node.keywords.split(",").forEach(pushTopic);
                } else if (Array.isArray(node.keywords)) {
                  node.keywords.forEach(pushTopic);
                }
              }
            }
          }
        } catch (_) {}

        // Collect article:tag meta tags
        try {
          var tagMetas = d.querySelectorAll('meta[property="article:tag"]');
          for (var t = 0; t < tagMetas.length; t++) {
            var tv = tagMetas[t] && tagMetas[t].getAttribute ? tagMetas[t].getAttribute("content") : "";
            if (tv) pushTopic(tv);
          }
        } catch (_) {}
      }

      var metaKeywords = getMeta('meta[name="keywords"]');
      if (metaKeywords) {
        metaKeywords.split(",").forEach(pushTopic);
      }
    }

    // URL path category fallback (e.g. /technology/ai-chip-race or /2026/12/finance/rates)
    var pathname = l && typeof l.pathname === "string" ? l.pathname : "/";
    var segs = pathname.split("/").filter(Boolean);
    for (var p = 0; p < segs.length && p < 3; p++) {
      var rawSeg = "";
      try { rawSeg = decodeURIComponent(segs[p]); } catch (_) { rawSeg = segs[p]; }
      var segSlug = normalizeTopicSlug(rawSeg);
      if (!segSlug) continue;
      // Skip long headline slugs (typically > 24 chars with 3+ hyphens) when picking a category
      var hyphenCount = (segSlug.match(/-/g) || []).length;
      if (segSlug.length <= 24 && hyphenCount <= 2) {
        if (!section) section = segSlug;
        pushTopic(segSlug);
        break;
      }
    }

    var primaryTopic = section || topics[0] || "general";
    var cleanTitle = sanitizeText(title, 120);
    var out = {
      topic: primaryTopic,
      topics: topics.length > 0 ? topics.slice(0, 5) : [primaryTopic],
      contentType: contentType || (segs.length >= 2 ? "article" : "page")
    };
    if (section) out.section = section;
    if (cleanTitle) out.title = cleanTitle;
    return out;
  }

  function classifyTrafficChannel(referrer, utm, currentHost) {
    var med = utm && utm.utm_medium ? String(utm.utm_medium).toLowerCase() : "";
    var src = utm && utm.utm_source ? String(utm.utm_source).toLowerCase() : "";
    if (med === "email" || med === "newsletter" || src === "newsletter") return "newsletter";
    if (med === "social" || med === "paid-social" || SOCIAL_HOST_RE.test(src)) return "social";
    if (med === "organic" || med === "cpc" || med === "search" || SEARCH_HOST_RE.test(src)) return "search";

    if (!referrer) return "direct";
    var refHost = "";
    try {
      if (typeof URL !== "undefined") {
        refHost = new URL(referrer).hostname.toLowerCase();
      } else {
        var m = String(referrer).match(/^https?:\/\/([^\/?#]+)/i);
        refHost = m ? m[1].toLowerCase() : "";
      }
    } catch (_) {
      return "direct";
    }
    if (!refHost) return "direct";
    if (currentHost && refHost === String(currentHost).toLowerCase()) return "direct";
    if (SEARCH_HOST_RE.test(refHost)) return "search";
    if (SOCIAL_HOST_RE.test(refHost)) return "social";
    return "referral";
  }

  function getDeviceClass() {
    if (typeof window === "undefined") return "unknown";
    var w = typeof window.innerWidth === "number" ? window.innerWidth : 0;
    if (w > 0) {
      if (w < 768) return "mobile";
      if (w < 1024) return "tablet";
      return "desktop";
    }
    var ua = typeof navigator !== "undefined" && navigator.userAgent ? navigator.userAgent : "";
    if (/Mobi|Android|iPhone/i.test(ua)) return "mobile";
    if (/iPad|Tablet/i.test(ua)) return "tablet";
    return "desktop";
  }

  function getTimeOfDayBucket() {
    var hr = new Date().getHours();
    if (hr >= 5 && hr < 12) return "morning";
    if (hr >= 12 && hr < 17) return "afternoon";
    if (hr >= 17 && hr < 22) return "evening";
    return "night";
  }

  function resolveFirstPartyAnonSession(allowPersist) {
    var fallbackId = "anon-" + randomHex(12);
    var res = { anonId: fallbackId, visitCount: 1, isReturningReader: false, persisted: false };
    if (!allowPersist) return res;
    try {
      if (typeof global.localStorage === "undefined" || !global.localStorage) return res;
      var storage = global.localStorage;
      var storedId = storage.getItem("ftdp_anon_id");
      var storedVisits = parseInt(storage.getItem("ftdp_visit_count") || "0", 10);
      var lastTs = parseInt(storage.getItem("ftdp_last_visit_ts") || "0", 10);
      var now = Date.now();
      if (!storedId) {
        storedId = fallbackId;
        storage.setItem("ftdp_anon_id", storedId);
      }
      var visits = isNaN(storedVisits) || storedVisits < 0 ? 0 : storedVisits;
      if (visits === 0 || !lastTs || now - lastTs > 30 * 60 * 1000) {
        visits += 1;
        storage.setItem("ftdp_visit_count", String(visits));
      }
      storage.setItem("ftdp_last_visit_ts", String(now));
      res.anonId = storedId;
      res.visitCount = visits;
      res.isReturningReader = visits > 1;
      res.persisted = true;
    } catch (_) {}
    return res;
  }

  function safeDecodeOnce(input) {
    try {
      return decodeURIComponent(input);
    } catch (_) {
      return input.replace(/(?:%[0-9a-fA-F]{2})+/g, function (seq) {
        try {
          return decodeURIComponent(seq);
        } catch (_2) {
          return seq;
        }
      });
    }
  }

  function decodeUriMultiPass(rawVal, maxPasses) {
    var cur = String(rawVal || "");
    var limit = maxPasses || 3;
    for (var i = 0; i < limit; i++) {
      var next = safeDecodeOnce(cur);
      if (next === cur) break;
      cur = next;
    }
    return cur;
  }

  function validateSnippetEndpoint(rawEp, label) {
    var clean = String(rawEp || "").trim().replace(/\/+$/, "");
    if (!clean) return "";
    var parsedEp = null;
    try {
      if (typeof URL !== "undefined") {
        parsedEp = new URL(clean);
      }
    } catch (_) {
      throw new Error(label + ": invalid endpoint URL");
    }
    if (parsedEp) {
      var epHost = String(parsedEp.hostname || "").toLowerCase().replace(/\.+$/, "");
      var isLocalEp = epHost === "localhost" || epHost === "127.0.0.1" || epHost === "[::1]" || epHost === "::1";
      if (parsedEp.protocol !== "https:" && !(parsedEp.protocol === "http:" && isLocalEp)) {
        throw new Error(label + ": endpoint must use https:// (except localhost)");
      }
    } else if (!/^https:\/\//i.test(clean) && !/^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i.test(clean)) {
      throw new Error(label + ": endpoint must use https:// (except localhost)");
    }
    return clean;
  }

  function classifyFormFields(fields, extraPiiNames) {
    var anon = {};
    var pii = {};
    var customPii = {};
    (extraPiiNames || []).forEach(function (n) { customPii[String(n).toLowerCase()] = true; });

    for (var i = 0; i < fields.length; i++) {
      var f = fields[i];
      if (!f || !f.name) continue;
      if (f.ignore) continue;
      var type = String(f.type || "text").toLowerCase();
      var name = String(f.name);
      if (!isSafeObjectKey(name)) continue;
      var nameLower = name.toLowerCase();
      var autoComp = String(f.autocomplete || "").toLowerCase().trim();

      // Hard blocklist: NEVER capture passwords, hidden secrets, payment CVV/card/OTP fields, or ignored fields
      if (
        type === "password" ||
        type === "file" ||
        type === "hidden" ||
        BLOCKED_FIELD_RE.test(nameLower) ||
        (autoComp && BLOCKED_AUTOCOMPLETE_RE.test(autoComp))
      ) {
        continue;
      }
      var val = f.value;
      if (val === undefined || val === null || val === "") continue;
      var valStr = String(val);

      // Value-level hard block for payment cards, SSNs, JWTs, API keys, or IPs regardless of input name
      API_KEY_VALUE_RE.lastIndex = 0;
      CARD_VALUE_RE.lastIndex = 0;
      SSN_VALUE_RE.lastIndex = 0;
      JWT_VALUE_RE.lastIndex = 0;
      IPV4_VALUE_RE.lastIndex = 0;
      IPV6_VALUE_RE.lastIndex = 0;
      if (
        API_KEY_VALUE_RE.test(valStr) ||
        CARD_VALUE_RE.test(valStr) ||
        SSN_VALUE_RE.test(valStr) ||
        JWT_VALUE_RE.test(valStr) ||
        IPV4_VALUE_RE.test(valStr) ||
        IPV6_VALUE_RE.test(valStr)
      ) {
        continue;
      }

      EMAIL_VALUE_RE.lastIndex = 0;
      PHONE_VALUE_RE.lastIndex = 0;
      UNFORMATTED_PHONE_RE.lastIndex = 0;
      if (
        type === "email" ||
        type === "tel" ||
        PII_FIELD_RE.test(nameLower) ||
        Object.prototype.hasOwnProperty.call(customPii, nameLower) ||
        EMAIL_VALUE_RE.test(valStr) ||
        PHONE_VALUE_RE.test(valStr) ||
        UNFORMATTED_PHONE_RE.test(valStr)
      ) {
        pii[name] = val;
      } else {
        anon[name] = sanitizeText(valStr, 120);
      }
    }
    return { anon: anon, pii: pii };
  }

  function hasSensitiveValue(raw) {
    if (!raw) return false;
    var s = String(raw);
    if (s.length > 160) return true;
    API_KEY_VALUE_RE.lastIndex = 0;
    EMAIL_VALUE_RE.lastIndex = 0;
    CARD_VALUE_RE.lastIndex = 0;
    SSN_VALUE_RE.lastIndex = 0;
    PHONE_VALUE_RE.lastIndex = 0;
    UNFORMATTED_PHONE_RE.lastIndex = 0;
    JWT_VALUE_RE.lastIndex = 0;
    IPV4_VALUE_RE.lastIndex = 0;
    IPV6_VALUE_RE.lastIndex = 0;
    return (
      API_KEY_VALUE_RE.test(s) ||
      EMAIL_VALUE_RE.test(s) ||
      SSN_VALUE_RE.test(s) ||
      CARD_VALUE_RE.test(s) ||
      PHONE_VALUE_RE.test(s) ||
      UNFORMATTED_PHONE_RE.test(s) ||
      JWT_VALUE_RE.test(s) ||
      IPV4_VALUE_RE.test(s) ||
      IPV6_VALUE_RE.test(s)
    );
  }

  function extractSafeCookies(cookieString, allowedCookies) {
    var result = { presentKeys: [], values: {} };
    if (!cookieString) return result;
    var allowSet = {};
    (allowedCookies || []).forEach(function (k) { allowSet[String(k)] = true; });

    var pairs = String(cookieString).split(";");
    for (var i = 0; i < pairs.length; i++) {
      var idx = pairs[i].indexOf("=");
      if (idx === -1) continue;
      var key = pairs[i].slice(0, idx).trim();
      var val = pairs[i].slice(idx + 1).trim();
      if (!key || !isSafeObjectKey(key) || BLOCKED_COOKIE_RE.test(key)) continue;
      if (!Object.prototype.hasOwnProperty.call(allowSet, key)) continue;
      result.presentKeys.push(key);
      var decoded = decodeUriMultiPass(val, 3);
      if (!hasSensitiveValue(decoded)) {
        result.values[key] = sanitizeText(decoded, 64);
      }
    }
    return result;
  }

  /**
   * Zero-PII First-Party Prior-Cookie Importer (v1.3.0).
   * Reads ONLY safe non-PII attribution, preference, and boolean returning-analytics hints
   * already set on this same first-party domain before FTDP loaded.
   * NEVER reads or transmits auth/session tokens, analytics visitor IDs, emails, IPs, or JWTs.
   */
  function importPriorFirstPartyCookies(cookieString, allowedCookies) {
    var out = {
      piiFields: 0,
      priorUtm: {},
      priorTopics: [],
      safePreferences: {},
      priorAnalyticsProviders: [],
      hadPriorAnalyticsCookie: false,
      inferredTrafficChannel: "",
      importedFieldCount: 0,
      blockedSensitiveCount: 0
    };
    if (!cookieString) return out;

    var allowSet = {};
    (allowedCookies || []).forEach(function (k) { allowSet[String(k).toLowerCase()] = true; });
    var topicSeen = {};
    var providerSeen = {};

    function addTopic(raw) {
      var slug = normalizeTopicSlug(raw);
      if (slug && !topicSeen[slug] && out.priorTopics.length < 8) {
        topicSeen[slug] = true;
        out.priorTopics.push(slug);
      }
    }
    function addProvider(name) {
      if (!providerSeen[name]) {
        providerSeen[name] = true;
        out.priorAnalyticsProviders.push(name);
        out.hadPriorAnalyticsCookie = true;
      }
    }

    var pairs = String(cookieString).split(";");
    for (var i = 0; i < pairs.length; i++) {
      var idx = pairs[i].indexOf("=");
      if (idx === -1) continue;
      var key = pairs[i].slice(0, idx).trim();
      var rawVal = pairs[i].slice(idx + 1).trim();
      if (!key) continue;
      var keyLower = key.toLowerCase();

      // 1. Hard-block sensitive/secret/auth/PII cookies
      if (BLOCKED_COOKIE_RE.test(keyLower)) {
        out.blockedSensitiveCount += 1;
        continue;
      }

      // 2. Detect prior first-party analytics presence (BOOLEAN ONLY — NEVER read visitor ID value!)
      if (keyLower === "_ga" || keyLower === "_gid" || /^_ga_/.test(keyLower)) {
        addProvider("ga4");
        continue;
      }
      if (keyLower === "_shopify_y" || keyLower === "_shopify_s") {
        addProvider("shopify");
        continue;
      }
      if (/^mp_/.test(keyLower)) {
        addProvider("mixpanel");
        continue;
      }
      if (/^ph_/.test(keyLower)) {
        addProvider("posthog");
        continue;
      }
      if (keyLower === "ajs_anonymous_id") {
        addProvider("segment");
        continue;
      }

      // 3. Parse legacy __utmz campaign attribution ONLY (strip numeric visitor hash prefix)
      if (keyLower === "__utmz") {
        var decUtmz = decodeUriMultiPass(rawVal, 3);
        var parts = decUtmz.split("|");
        for (var p = 0; p < parts.length; p++) {
          var m = parts[p].match(/(utmcsr|utmcmd|utmccn)=([^|;]+)/i);
          if (!m) continue;
          var valClean = sanitizeText(m[2], 48);
          if (!valClean || hasSensitiveValue(valClean)) continue;
          if (m[1].toLowerCase() === "utmcsr") out.priorUtm.utm_source = valClean;
          if (m[1].toLowerCase() === "utmcmd") out.priorUtm.utm_medium = valClean;
          if (m[1].toLowerCase() === "utmccn") out.priorUtm.utm_campaign = valClean;
        }
        continue;
      }

      var decoded = decodeUriMultiPass(rawVal, 3);

      // 4. Value-level PII firewall
      if (hasSensitiveValue(decoded)) {
        out.blockedSensitiveCount += 1;
        continue;
      }

      // 5. Prior UTM / attribution cookies
      var utmMatch = keyLower.match(PRIOR_UTM_COOKIE_RE);
      if (utmMatch) {
        var canon = utmMatch[1].toLowerCase();
        var safeAttr = sanitizeText(decoded, 64);
        if (safeAttr) {
          if (canon === "ref" || canon === "referrer" || canon === "initial_referrer" || canon === "landing_source") {
            // Strip query strings from stored referrer URLs
            safeAttr = safeAttr.split("?")[0].slice(0, 64);
            out.priorUtm.utm_source = out.priorUtm.utm_source || safeAttr;
          } else {
            out.priorUtm[canon] = safeAttr;
          }
          out.importedFieldCount += 1;
        }
        continue;
      }

      // 6. Safe preference / interest / publisher-whitelisted non-PII cookies
      if (isSafeObjectKey(key) && (SAFE_PREF_COOKIE_RE.test(keyLower) || Object.prototype.hasOwnProperty.call(allowSet, keyLower))) {
        var safePref = sanitizeText(decoded, 48);
        if (!safePref) continue;
        if (/topic|category|section|interest/i.test(keyLower)) {
          safePref.split(/[,|]/).forEach(addTopic);
        }
        out.safePreferences[key] = safePref;
        out.importedFieldCount += 1;
      }
    }

    if (Object.keys(out.priorUtm).length > 0) {
      out.inferredTrafficChannel = classifyTrafficChannel("", out.priorUtm, "");
      if (out.inferredTrafficChannel === "direct" && out.priorUtm.utm_source) {
        out.inferredTrafficChannel = classifyTrafficChannel("https://" + out.priorUtm.utm_source.replace(/^https?:\/\//i, ""), out.priorUtm, "");
      }
    }
    return out;
  }

  /**
   * Salted SHA-256 Cookie-Bridge (v1.4.0).
   * Locally hashes a returning visitor's first-party analytics cookie ID (_ga, _shopify_y,
   * ajs_anonymous_id, or mp_*) using the exact same salted SHA-256 formula as the FTDP
   * Historical Importer & Connectors: SHA-256(deploymentId + ":visitor:" + normalizedId).
   * The raw cookie ID is discarded immediately and NEVER leaves the browser.
   */
  function normalizeBridgeVisitorId(provider, rawVal) {
    if (!rawVal) return "";
    var s = String(rawVal).trim();
    try { s = decodeURIComponent(s); } catch (_) {}
    s = s.replace(/^"+|"+$/g, "").trim();
    if (!s) return "";
    // Parse Mixpanel JSON BEFORE checking 160-char length limit, then inspect distinct_id for sensitive values
    if (provider === "mixpanel") {
      try {
        var parsed = JSON.parse(s);
        if (parsed && typeof parsed.distinct_id === "string") {
          var did = parsed.distinct_id.trim();
          if (did && !hasSensitiveValue(did) && /^[0-9a-zA-Z._:-]{4,96}$/.test(did)) {
            return did.slice(0, 64);
          }
        }
      } catch (_) {}
      return "";
    }
    if (hasSensitiveValue(s)) return "";
    if (provider === "ga4") {
      // Strip GA1.1. / GA1.2. prefix so cookie & GA4 export client_id hash identically
      var stripped = s.replace(/^GA\d+\.\d+\./i, "");
      return /^[0-9a-zA-Z._-]{6,64}$/.test(stripped) ? stripped : "";
    }
    return /^[0-9a-zA-Z._-]{6,96}$/.test(s) ? s : "";
  }

  function extractBridgeableFirstPartyCookie(cookieString) {
    if (!cookieString) return null;
    var candidates = {};
    var pairs = String(cookieString).split(";");
    for (var i = 0; i < pairs.length; i++) {
      var idx = pairs[i].indexOf("=");
      if (idx === -1) continue;
      var key = pairs[i].slice(0, idx).trim();
      var rawVal = pairs[i].slice(idx + 1).trim();
      if (!key || !rawVal) continue;
      var keyLower = key.toLowerCase();
      if (BLOCKED_COOKIE_RE.test(keyLower)) continue;
      if (keyLower === "_ga" && !candidates.ga4) {
        var gaId = normalizeBridgeVisitorId("ga4", rawVal);
        if (gaId) candidates.ga4 = gaId;
      } else if (keyLower === "_shopify_y" && !candidates.shopify) {
        var shId = normalizeBridgeVisitorId("shopify", rawVal);
        if (shId) candidates.shopify = shId;
      } else if (keyLower === "ajs_anonymous_id" && !candidates.segment) {
        var segId = normalizeBridgeVisitorId("segment", rawVal);
        if (segId) candidates.segment = segId;
      } else if (/^mp_/.test(keyLower) && !candidates.mixpanel) {
        var mpId = normalizeBridgeVisitorId("mixpanel", rawVal);
        if (mpId) candidates.mixpanel = mpId;
      }
    }
    var order = ["ga4", "shopify", "segment", "mixpanel"];
    for (var j = 0; j < order.length; j++) {
      var prov = order[j];
      if (candidates[prov]) {
        return { provider: prov, normalizedId: candidates[prov] };
      }
    }
    return null;
  }

  async function resolveCookieBridgeHash(cookieString, deploymentId) {
    if (!cookieString || !deploymentId) return null;
    var found = extractBridgeableFirstPartyCookie(cookieString);
    if (!found) return null;
    var hash = await sha256Hex(String(deploymentId) + ":visitor:" + found.normalizedId);
    // Raw cookie ID is intentionally never returned or stored
    return { matched: true, provider: found.provider, uidHash: hash };
  }

  function extractUtmParams(searchStr) {
    var out = {};
    if (!searchStr) return out;
    try {
      var params = new URLSearchParams(searchStr);
      ["utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content"].forEach(function (k) {
        var v = params.get(k);
        if (v) out[k] = sanitizeText(v, 80);
      });
    } catch (_) {}
    return out;
  }

  var state = {
    endpoint: "",
    deploymentId: "",
    namespace: "web",
    userId: "",
    explicitUserId: false,
    anonSessionPersisted: false,
    cookieBridge: true,
    bridgedUidHash: "",
    cookieBridgeProvider: "",
    visitCount: 1,
    isReturningReader: false,
    payoutRail: "",
    contributorWallet: "",
    contributorSolanaWallet: "",
    consentFlags: "0",
    apiKey: "",
    writeToken: "",
    autoCapture: {
      pageViews: false,
      forms: false,
      clicks: false,
      cookies: false,
      scrollDepth: false,
      ecommerce: true,
      spaRoutes: true,
      articleMeta: true,
      outboundClicks: true,
      activeReadTime: true,
      searchQueries: true,
      sessionContext: true
    },
    piiFieldNames: [],
    allowedCookies: [],
    listenersAttached: false,
    historyPatched: false,
    dataLayerPatched: false,
    gtagPatched: false,
    inCommerceMirror: false,
    recentEcommerce: {},
    pageViewSent: false,
    currentPath: "/",
    currentTopic: "general",
    currentRouteKey: "",
    maxScrollPct: 0,
    activeReadMs: 0,
    activeStartMs: null,
    readCompleteSent: false,
    readCheckTimer: null,
    compliance: {
      policyVersion: "2026-04",
      policyHash: "",
      jurisdiction: "GLOBAL",
      defaultListSlug: "default-contacts"
    },
    consentListeners: []
  };

  function parseMaskBigInt(raw) {
    try {
      var s = String(raw === undefined || raw === null ? "0" : raw).trim();
      if (!s) return 0n;
      var v = BigInt(s);
      return v > 0n ? v : 0n;
    } catch (_) {
      return 0n;
    }
  }

  function hasConsent(requiredMask) {
    var current = parseMaskBigInt(state.consentFlags);
    if (requiredMask === undefined || requiredMask === null) {
      return current > 0n;
    }
    var req = parseMaskBigInt(requiredMask);
    if (req <= 0n) return false;
    return (current & req) === req;
  }

  function notifyConsentListeners() {
    var currentStr = String(state.consentFlags || "0");
    var list = state.consentListeners.slice();
    for (var i = 0; i < list.length; i++) {
      var entry = list[i];
      if (!entry || entry.removed) continue;
      var granted = hasConsent(entry.mask);
      var wasGranted = entry.lastGranted;
      entry.lastGranted = granted;
      if (granted && (!entry.fired || (entry.repeat && !wasGranted))) {
        entry.fired = true;
        try {
          entry.fn({ consentFlags: currentStr, requiredMask: entry.mask.toString() });
        } catch (_) {}
      } else if (!granted && wasGranted && typeof entry.onRevoke === "function") {
        try {
          entry.onRevoke({ consentFlags: currentStr, requiredMask: entry.mask.toString() });
        } catch (_) {}
      }
    }
    try {
      if (typeof CustomEvent === "function" && typeof global.dispatchEvent === "function") {
        global.dispatchEvent(new CustomEvent("ftdp:consent-change", { detail: { consentFlags: currentStr } }));
      }
    } catch (_) {}
  }

  function startActiveTimer() {
    if (state.activeStartMs !== null) return;
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
    state.activeStartMs = Date.now();
  }

  function pauseActiveTimer() {
    if (state.activeStartMs === null) return;
    state.activeReadMs += Math.max(0, Date.now() - state.activeStartMs);
    state.activeStartMs = null;
  }

  function getActiveReadSeconds() {
    var total = state.activeReadMs;
    if (state.activeStartMs !== null) {
      total += Math.max(0, Date.now() - state.activeStartMs);
    }
    return Math.round(total / 1000);
  }

  function resetRouteEngagement(newPath, newRouteKey) {
    state.currentPath = newPath || "/";
    state.currentRouteKey = newRouteKey || state.currentPath;
    state.maxScrollPct = 0;
    state.activeReadMs = 0;
    state.activeStartMs = null;
    state.readCompleteSent = false;
    startActiveTimer();
  }

  async function sendRecord(eventName, anonPayload, piiPayload, dataId) {
    if (!state.endpoint || !state.deploymentId) {
      throw new Error("FTDP snippet not initialized: call FTDP.init({ endpoint, deploymentId })");
    }
    var uidHash = "";
    if (state.cookieBridge !== false && !state.explicitUserId && typeof document !== "undefined") {
      if (!state.bridgedUidHash) {
        var bridged = await resolveCookieBridgeHash(document.cookie || "", state.deploymentId);
        if (bridged && bridged.matched) {
          state.bridgedUidHash = bridged.uidHash;
          state.cookieBridgeProvider = bridged.provider;
        }
      }
      if (state.bridgedUidHash) {
        uidHash = state.bridgedUidHash;
      }
    }
    if (!uidHash) {
      uidHash = await sha256Hex(state.namespace + ":" + state.userId);
    }
    var anonObj = Object.assign(
      { event: eventName },
      anonPayload || {},
      state.cookieBridgeProvider ? { cookieBridgeProvider: state.cookieBridgeProvider, cookieBridgeMatched: true } : {},
      state.payoutRail ? { payoutRail: state.payoutRail } : {},
      state.contributorWallet ? { contributorWallet: state.contributorWallet } : {},
      state.contributorSolanaWallet ? { contributorSolanaWallet: state.contributorSolanaWallet } : {}
    );
    var body = {
      meta: {
        recordId: Date.now() + "-" + randomHex(6),
        deploymentId: state.deploymentId,
        uidHash: uidHash,
        dataId: dataId,
        schemaVersion: "1.0.0",
        timestamp: Math.floor(Date.now() / 1000),
        source: "webSdk"
      },
      flags: state.consentFlags,
      anon: anonObj
    };
    if (piiPayload && Object.keys(piiPayload).length > 0) {
      body.pii = piiPayload;
    }

    var headers = { "Content-Type": "application/json" };
    if (state.apiKey) headers["x-ftdp-api-key"] = state.apiKey;
    if (state.writeToken) headers["x-ftdp-write-token"] = state.writeToken;

    var res = await global.fetch(
      state.endpoint + "/v1/records",
      { method: "POST", headers: headers, body: JSON.stringify(body), keepalive: true, redirect: "error" }
    );
    if (!res.ok) throw new Error("FTDP ingest failed: HTTP " + res.status);
    return res.json();
  }

  function buildPageViewPayload(isSpaNav) {
    var loc = typeof location !== "undefined" ? location : { pathname: "/", search: "", hostname: "" };
    var doc = typeof document !== "undefined" ? document : { referrer: "", cookie: "" };
    var utm = extractUtmParams(loc.search);
    var cleanRef = sanitizeReferrer(doc.referrer || "");
    var payload = {
      path: loc.pathname,
      host: loc.hostname,
      referrer: cleanRef,
      utm: utm,
      snippetVersion: SNIPPET_VERSION
    };
    if (isSpaNav) payload.isSpaNavigation = true;

    if (state.autoCapture.articleMeta !== false) {
      var ctx = extractArticleContext(doc, loc);
      state.currentTopic = ctx.topic;
      payload.topic = ctx.topic;
      payload.topics = ctx.topics;
      payload.contentType = ctx.contentType;
      if (ctx.section) payload.section = ctx.section;
      if (ctx.title) payload.title = ctx.title;
    }

    if (state.autoCapture.sessionContext !== false) {
      payload.isReturningReader = state.isReturningReader;
      payload.visitCount = state.visitCount;
      payload.deviceClass = getDeviceClass();
      payload.trafficChannel = classifyTrafficChannel(doc.referrer || "", utm, loc.hostname);
      payload.timeOfDayBucket = getTimeOfDayBucket();
      if (typeof navigator !== "undefined" && navigator.language) {
        payload.language = String(navigator.language).slice(0, 16);
      }
    }

    if (state.autoCapture.cookies) {
      payload.cookies = extractSafeCookies(doc.cookie, state.allowedCookies);
    }
    return payload;
  }

  function emitPriorCookieImportOnce() {
    if (
      !state.autoCapture.cookies ||
      state.autoCapture.priorCookieImport === false ||
      !hasConsent() ||
      !state.endpoint ||
      !state.deploymentId ||
      typeof document === "undefined"
    ) {
      return;
    }
    var sessKey = "ftdp_prior_cookie_imported:" + state.deploymentId;
    try {
      if (typeof global.sessionStorage !== "undefined" && global.sessionStorage.getItem(sessKey)) {
        return;
      }
    } catch (_) {}

    var imported = importPriorFirstPartyCookies(document.cookie || "", state.allowedCookies);
    var hasSignal =
      imported.importedFieldCount > 0 ||
      imported.hadPriorAnalyticsCookie ||
      imported.priorTopics.length > 0 ||
      Object.keys(imported.priorUtm).length > 0;
    if (!hasSignal) return;

    try {
      if (typeof global.sessionStorage !== "undefined") {
        global.sessionStorage.setItem(sessKey, "1");
      }
    } catch (_) {}

    var payload = {
      piiFields: 0,
      topic: imported.priorTopics[0] || state.currentTopic || "general",
      priorTopics: imported.priorTopics,
      priorUtm: imported.priorUtm,
      safePreferences: imported.safePreferences,
      hadPriorAnalyticsCookie: imported.hadPriorAnalyticsCookie,
      priorAnalyticsProviders: imported.priorAnalyticsProviders,
      importedFieldCount: imported.importedFieldCount,
      blockedSensitiveCount: imported.blockedSensitiveCount,
      isReturningReader: imported.hadPriorAnalyticsCookie || state.isReturningReader,
      snippetVersion: SNIPPET_VERSION
    };
    if (imported.inferredTrafficChannel) {
      payload.trafficChannel = imported.inferredTrafficChannel;
    }
    sendRecord("prior_cookie_import", payload).catch(function () {});
  }

  function emitInitialPageView() {
    if (state.pageViewSent || !state.autoCapture.pageViews || !hasConsent() || !state.endpoint || !state.deploymentId) {
      return;
    }
    state.pageViewSent = true;
    var loc = typeof location !== "undefined" ? location : { pathname: "/", search: "" };
    resetRouteEngagement(loc.pathname || "/", (loc.pathname || "/") + (loc.search || ""));
    sendRecord("page_view", buildPageViewPayload(false)).catch(function () {});
    emitPriorCookieImportOnce();
  }

  function maybeEmitReadComplete() {
    if (
      state.readCompleteSent ||
      !state.autoCapture.scrollDepth ||
      state.autoCapture.activeReadTime === false ||
      !hasConsent() ||
      !state.endpoint ||
      !state.deploymentId
    ) {
      return;
    }
    var secs = getActiveReadSeconds();
    if (state.maxScrollPct >= 75 && secs >= 15) {
      state.readCompleteSent = true;
      var ctx = extractArticleContext();
      sendRecord("article_read_complete", {
        path: state.currentPath,
        topic: ctx.topic,
        topics: ctx.topics,
        title: ctx.title || "",
        maxScrollPct: state.maxScrollPct,
        activeReadSeconds: secs
      }).catch(function () {});
    }
  }

  function flushRouteEngagement() {
    if (!hasConsent() || !state.autoCapture.scrollDepth || !state.endpoint || !state.deploymentId) return;
    pauseActiveTimer();
    var secs = getActiveReadSeconds();
    if (state.maxScrollPct <= 0 && secs < 3) return;
    var payload = {
      maxScrollPct: state.maxScrollPct,
      path: state.currentPath,
      topic: state.currentTopic || "general"
    };
    if (state.autoCapture.activeReadTime !== false) {
      payload.activeReadSeconds = secs;
    }
    sendRecord("scroll_depth", payload).catch(function () {});
  }

  function handleSpaRouteChange() {
    if (typeof location === "undefined") return;
    var nextKey = (location.pathname || "/") + (location.search || "");
    if (nextKey === state.currentRouteKey) return;
    flushRouteEngagement();
    resetRouteEngagement(location.pathname || "/", nextKey);
    if (!state.autoCapture.pageViews || !hasConsent() || !state.endpoint || !state.deploymentId) return;
    var emitNext = function () {
      sendRecord("page_view", buildPageViewPayload(true)).catch(function () {});
    };
    if (typeof setTimeout === "function") {
      setTimeout(emitNext, 80);
    } else {
      emitNext();
    }
  }

  function patchSpaHistory() {
    if (state.historyPatched || typeof window === "undefined" || typeof history === "undefined") return;
    state.historyPatched = true;
    ["pushState", "replaceState"].forEach(function (fnName) {
      var orig = history[fnName];
      if (typeof orig !== "function") return;
      history[fnName] = function () {
        var ret = orig.apply(this, arguments);
        handleSpaRouteChange();
        return ret;
      };
    });
    window.addEventListener("popstate", handleSpaRouteChange);
  }

  var ECOMMERCE_EVENTS = {
    view_item_list: true,
    view_item: true,
    select_item: true,
    add_to_cart: true,
    remove_from_cart: true,
    view_cart: true,
    begin_checkout: true,
    add_shipping_info: true,
    add_payment_info: true,
    purchase: true
  };

  function safeCommerceNumber(raw, isInt) {
    var n = Number(raw);
    if (!isFinite(n) || n < 0) return undefined;
    return isInt ? Math.floor(n) : Math.round(n * 100) / 100;
  }

  function safeCommerceText(raw, maxLen) {
    if (typeof raw !== "string") return undefined;
    var clean = sanitizeText(raw, maxLen);
    if (!clean || /\[redacted-/i.test(clean)) return undefined;
    return clean;
  }

  function safeCommerceSlug(raw, maxLen) {
    if (typeof raw !== "string") return undefined;
    var clean = safeCommerceText(raw, maxLen || 64);
    if (!clean) return undefined;
    var slug = clean.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, maxLen || 64);
    if (!slug || /^redacted-/.test(slug)) return undefined;
    return slug;
  }

  function sanitizeEcommerceItem(item) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    var out = {};
    var id = safeCommerceSlug(item.item_id || item.sku || item.id, 64);
    var name = safeCommerceText(item.item_name || item.name, 80);
    var brand = safeCommerceText(item.item_brand || item.brand, 48);
    var cat = safeCommerceSlug(item.item_category || item.category, 48);
    var cat2 = safeCommerceSlug(item.item_category2, 48);
    var variant = safeCommerceText(item.item_variant || item.variant, 40);
    var price = safeCommerceNumber(item.price, false);
    var qty = safeCommerceNumber(item.quantity, true);
    var idx = safeCommerceNumber(item.index, true);
    if (id) out.item_id = id;
    if (name) out.item_name = name;
    if (brand) out.item_brand = brand;
    if (cat) out.item_category = cat;
    if (cat2) out.item_category2 = cat2;
    if (variant) out.item_variant = variant;
    if (price !== undefined) out.price = price;
    if (qty !== undefined && qty > 0) out.quantity = qty;
    if (idx !== undefined) out.index = idx;
    return Object.keys(out).length > 0 ? out : null;
  }

  function sanitizeEcommercePayload(raw) {
    var src = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
    var out = {};
    if (typeof src.currency === "string" && /^[a-zA-Z]{3,4}$/.test(src.currency.trim())) {
      out.currency = src.currency.trim().toUpperCase();
    }
    var val = safeCommerceNumber(src.value, false);
    if (val !== undefined) out.value = val;
    var ship = safeCommerceNumber(src.shipping, false);
    if (ship !== undefined) out.shipping = ship;
    var tax = safeCommerceNumber(src.tax, false);
    if (tax !== undefined) out.tax = tax;
    var disc = safeCommerceNumber(src.discount, false);
    if (disc !== undefined) out.discount = disc;

    var itemId = safeCommerceSlug(src.item_id || src.sku, 64);
    if (itemId) out.item_id = itemId;
    var itemName = safeCommerceText(src.item_name, 80);
    if (itemName) out.item_name = itemName;
    var itemBrand = safeCommerceText(src.item_brand, 48);
    if (itemBrand) out.item_brand = itemBrand;
    var itemCat = safeCommerceSlug(src.item_category, 48);
    if (itemCat) out.item_category = itemCat;
    var itemVar = safeCommerceText(src.item_variant || src.variant, 40);
    if (itemVar) out.item_variant = itemVar;
    var listId = safeCommerceSlug(src.item_list_id, 64);
    if (listId) out.item_list_id = listId;
    var listName = safeCommerceText(src.item_list_name, 80);
    if (listName) out.item_list_name = listName;
    var payType = safeCommerceSlug(src.payment_type || src.payment_tab || src.mode, 32);
    if (payType) out.payment_type = payType;
    var sourceTag = safeCommerceSlug(src.source, 32);
    if (sourceTag) out.source = sourceTag;
    if (typeof src.coupon === "string" && src.coupon.trim()) {
      out.coupon_applied = true;
    } else if (typeof src.coupon_applied === "boolean") {
      out.coupon_applied = src.coupon_applied;
    }

    var rawItems = Array.isArray(src.items) ? src.items : [];
    var cleanItems = [];
    var computedCount = 0;
    for (var i = 0; i < rawItems.length && cleanItems.length < 10; i++) {
      var ci = sanitizeEcommerceItem(rawItems[i]);
      if (ci) {
        cleanItems.push(ci);
        computedCount += ci.quantity || 1;
      }
    }
    if (cleanItems.length > 0) {
      out.items = cleanItems;
      out.item_count = computedCount;
    } else {
      var explicitCount = safeCommerceNumber(src.item_count !== undefined ? src.item_count : src.quantity, true);
      if (explicitCount !== undefined && explicitCount > 0) out.item_count = explicitCount;
    }

    var rawTxId =
      typeof src.transaction_id === "string" && src.transaction_id.trim()
        ? src.transaction_id.trim()
        : typeof src.order_id === "string" && src.order_id.trim()
        ? src.order_id.trim()
        : "";
    return { sanitized: out, rawOrderId: rawTxId };
  }

  function shouldDedupeEcommerce(eventName, sanitized, rawOrderId) {
    var now = Date.now();
    var map = state.recentEcommerce || (state.recentEcommerce = {});
    for (var k in map) {
      if (Object.prototype.hasOwnProperty.call(map, k) && now - map[k] > 5000) {
        delete map[k];
      }
    }
    var sig = "";
    try {
      sig = eventName + "|" + (rawOrderId || "") + "|" + JSON.stringify(sanitized);
    } catch (_) {
      sig = eventName + "|" + (rawOrderId || "");
    }
    var prev = map[sig];
    if (prev && now - prev < 1500) {
      return true;
    }
    map[sig] = now;
    return false;
  }

  function emitEcommerceEvent(eventName, rawPayload, dataId) {
    if (!hasConsent()) {
      return Promise.resolve({ accepted: false, skipped: true, reason: "no_consent" });
    }
    var normName = safeCommerceSlug(eventName, 40) || "view_item";
    var prep = sanitizeEcommercePayload(rawPayload);
    if (shouldDedupeEcommerce(normName, prep.sanitized, prep.rawOrderId)) {
      return Promise.resolve({ accepted: false, skipped: true, reason: "duplicate_commerce_event" });
    }
    var ctx = extractArticleContext();
    var payload = Object.assign(
      {
        topic: ctx.topic,
        path: typeof location !== "undefined" ? location.pathname : "/",
        funnel: "ecommerce",
        snippetVersion: SNIPPET_VERSION
      },
      prep.sanitized
    );
    var sendWithOrderHash = function () {
      if (!prep.rawOrderId) {
        return sendRecord(normName, payload, undefined, dataId);
      }
      return sha256Hex("ftdp:order:" + String(state.deploymentId || "") + ":" + prep.rawOrderId)
        .then(function (digest) {
          payload.orderHash = "ord_" + digest.slice(2, 18);
          return sendRecord(normName, payload, undefined, dataId);
        })
        .catch(function () {
          return sendRecord(normName, payload, undefined, dataId);
        });
    };
    return sendWithOrderHash();
  }

  function handlePotentialCommerceCall(argsLike) {
    if (state.inCommerceMirror || !argsLike || !hasConsent()) return;
    if (state.autoCapture.ecommerce === false) return;
    state.inCommerceMirror = true;
    try {
      // Shape 1: GA4 gtag('event', eventName, params)
      if (argsLike.length >= 2 && argsLike[0] === "event" && typeof argsLike[1] === "string") {
        var evName = argsLike[1].trim().toLowerCase();
        if (ECOMMERCE_EVENTS[evName]) {
          emitEcommerceEvent(evName, argsLike[2]).catch(function () {});
        }
        return;
      }
      // Shape 2: GTM dataLayer.push({ event: 'add_to_cart', ecommerce: { ... } })
      var first = argsLike[0];
      if (first && typeof first === "object" && !Array.isArray(first) && typeof first.event === "string") {
        var gtmName = first.event.trim().toLowerCase();
        if (ECOMMERCE_EVENTS[gtmName]) {
          var merged = Object.assign(
            {},
            first,
            first.ecommerce && typeof first.ecommerce === "object" ? first.ecommerce : {}
          );
          emitEcommerceEvent(gtmName, merged).catch(function () {});
        }
      }
    } finally {
      state.inCommerceMirror = false;
    }
  }

  function attachEcommerceAutoCapture() {
    if (typeof window === "undefined" || state.autoCapture.ecommerce === false) return;
    if (!state.gtagPatched && typeof window.gtag === "function") {
      var origGtag = window.gtag;
      if (!origGtag.__ftdpCommerceWrapped) {
        var wrappedGtag = function () {
          var ret = origGtag.apply(this, arguments);
          handlePotentialCommerceCall(arguments);
          return ret;
        };
        wrappedGtag.__ftdpCommerceWrapped = true;
        window.gtag = wrappedGtag;
      }
      state.gtagPatched = true;
    }
    if (!state.dataLayerPatched && Array.isArray(window.dataLayer) && typeof window.dataLayer.push === "function") {
      var origPush = window.dataLayer.push;
      if (!origPush.__ftdpCommerceWrapped) {
        var wrappedPush = function () {
          var ret = origPush.apply(this, arguments);
          for (var i = 0; i < arguments.length; i++) {
            var entry = arguments[i];
            if (entry && typeof entry === "object" && typeof entry.length === "number" && !Array.isArray(entry)) {
              handlePotentialCommerceCall(entry);
            } else {
              handlePotentialCommerceCall([entry]);
            }
          }
          return ret;
        };
        wrappedPush.__ftdpCommerceWrapped = true;
        window.dataLayer.push = wrappedPush;
      }
      state.dataLayerPatched = true;
    }
  }

  function attachBrowserAutoCapture() {
    emitInitialPageView();
    attachEcommerceAutoCapture();
    if (state.listenersAttached || typeof document === "undefined") return;
    state.listenersAttached = true;

    if (state.autoCapture.pageViews && state.autoCapture.spaRoutes !== false) {
      patchSpaHistory();
    }

    if (state.autoCapture.forms) {
      document.addEventListener("submit", function (ev) {
        var form = ev.target;
        if (!form || !form.elements || form.hasAttribute("data-ftdp-ignore")) return;

        // Declarative zero-JS compliance opt-in capture (works even before analytics consent is granted)
        if (
          form.getAttribute &&
          (form.hasAttribute("data-ftdp-compliance-list") || form.hasAttribute("data-ftdp-purposes"))
        ) {
          var consentBox = form.querySelector ? form.querySelector("[data-ftdp-consent-checkbox]") : null;
          if (consentBox && consentBox.checked) {
            var optEmail = "";
            var optName = "";
            for (var c = 0; c < form.elements.length; c++) {
              var ce = form.elements[c];
              if (!ce || (ce.hasAttribute && ce.hasAttribute("data-ftdp-ignore"))) continue;
              var ct = String(ce.type || "").toLowerCase();
              var cn = String(ce.name || "").toLowerCase();
              if (!optEmail && (ct === "email" || /email|e-mail/.test(cn)) && ce.value) {
                optEmail = String(ce.value).trim();
              } else if (!optName && /full.?name|first.?name|^name$/.test(cn) && ce.value) {
                optName = sanitizeText(ce.value, 80);
              }
            }
            if (optEmail || state.userId) {
              var rawPurposes = form.getAttribute("data-ftdp-purposes") || "marketing_email";
              var parsedPurposes = rawPurposes
                .split(",")
                .map(function (p) { return p.trim().toLowerCase(); })
                .filter(Boolean);
              FTDP.recordOptIn({
                email: optEmail || undefined,
                name: optName || undefined,
                listSlug: form.getAttribute("data-ftdp-compliance-list") || state.compliance.defaultListSlug,
                purposes: parsedPurposes.length > 0 ? parsedPurposes : ["marketing_email"],
                jurisdiction: form.getAttribute("data-ftdp-jurisdiction") || state.compliance.jurisdiction,
                policyVersion: form.getAttribute("data-ftdp-policy-version") || state.compliance.policyVersion,
                optInMethod: "checkbox_form",
                legalBasis: "explicit_opt_in"
              }).catch(function (err) {
                try {
                  if (typeof console !== "undefined" && typeof console.warn === "function") {
                    console.warn("[FTDP] declarative recordOptIn failed:", err && err.message ? err.message : String(err));
                  }
                } catch (_) {}
                try {
                  if (typeof CustomEvent === "function" && form && typeof form.dispatchEvent === "function") {
                    form.dispatchEvent(new CustomEvent("ftdp:optin-error", { detail: { error: err && err.message ? err.message : String(err) } }));
                  }
                } catch (_) {}
              });
            }
          }
        }

        if (!hasConsent()) return;
        var ctx = extractArticleContext();
        var rawFields = [];
        var searchVal = "";
        var isSearchForm =
          (form.getAttribute && String(form.getAttribute("role") || "").toLowerCase() === "search");

        for (var i = 0; i < form.elements.length; i++) {
          var el = form.elements[i];
          if (!el) continue;
          if (el.hasAttribute && el.hasAttribute("data-ftdp-ignore")) continue;
          var elType = String(el.type || "text").toLowerCase();
          var elName = String(el.name || "");
          var elAuto = String((el.getAttribute && el.getAttribute("autocomplete")) || el.autocomplete || "").toLowerCase().trim();
          var isBlockedInput =
            elType === "password" ||
            elType === "hidden" ||
            elType === "file" ||
            elType === "email" ||
            elType === "tel" ||
            BLOCKED_FIELD_RE.test(elName) ||
            PII_FIELD_RE.test(elName) ||
            (elAuto && BLOCKED_AUTOCOMPLETE_RE.test(elAuto));
          if (
            !isBlockedInput &&
            state.autoCapture.searchQueries !== false &&
            (elType === "search" || isSearchForm || SEARCH_FIELD_RE.test(elName)) &&
            el.value &&
            !searchVal
          ) {
            searchVal = sanitizeText(el.value, 100);
          }
          if (!elName) continue;
          if ((elType === "checkbox" || elType === "radio") && !el.checked) continue;
          rawFields.push({ name: elName, type: elType, value: el.value, autocomplete: elAuto, ignore: false });
        }

        if (searchVal && state.autoCapture.searchQueries !== false) {
          if (!/^(\[redacted-[a-z]+\]\s*)+$/i.test(searchVal)) {
            sendRecord("search_query", {
              query: searchVal,
              topic: ctx.topic,
              path: typeof location !== "undefined" ? location.pathname : "/"
            }).catch(function () {});
          }
          return;
        }

        var classified = classifyFormFields(rawFields, state.piiFieldNames);
        sendRecord(
          "form_submit",
          {
            formId: form.id || form.getAttribute("name") || "unnamed-form",
            topic: ctx.topic,
            path: typeof location !== "undefined" ? location.pathname : "/",
            fields: classified.anon
          },
          classified.pii
        ).catch(function () {});
      }, true);
    }

    if (state.autoCapture.clicks) {
      document.addEventListener("click", function (ev) {
        if (!hasConsent()) return;
        var target = ev.target && ev.target.closest ? ev.target.closest("a,button,[data-ftdp-track]") : null;
        if (!target || target.hasAttribute("data-ftdp-ignore")) return;
        var ctx = extractArticleContext();
        var href = target.getAttribute("href") || "";
        var cleanLabel = sanitizeText(
          target.getAttribute("data-ftdp-track") || (target.textContent || "").trim(),
          80
        );
        var currentPath = typeof location !== "undefined" ? location.pathname : "/";

        if (
          state.autoCapture.outboundClicks !== false &&
          target.tagName &&
          target.tagName.toLowerCase() === "a" &&
          href &&
          typeof location !== "undefined" &&
          typeof URL !== "undefined"
        ) {
          try {
            var parsedUrl = new URL(href, location.href);
            if (
              (parsedUrl.protocol === "http:" || parsedUrl.protocol === "https:") &&
              parsedUrl.hostname &&
              parsedUrl.hostname !== location.hostname
            ) {
              sendRecord("outbound_click", {
                destinationHost: parsedUrl.hostname.toLowerCase(),
                destinationPath: parsedUrl.pathname.slice(0, 160),
                label: cleanLabel,
                topic: ctx.topic,
                path: currentPath
              }).catch(function () {});
              return;
            }
          } catch (_) {}
        }

        // Strip query params & fragments from internal hrefs and drop mailto/tel/javascript/sms/data links
        var safeHref = /^(mailto|tel|javascript|sms|data):/i.test(href.trim())
          ? ""
          : href.split("?")[0].split("#")[0].slice(0, 160);
        sendRecord("ui_click", {
          tag: target.tagName.toLowerCase(),
          id: target.id || "",
          href: safeHref,
          label: cleanLabel,
          topic: ctx.topic,
          path: currentPath
        }).catch(function () {});
      }, true);
    }

    if (state.autoCapture.scrollDepth && typeof window !== "undefined") {
      startActiveTimer();
      window.addEventListener("scroll", function () {
        var docH = Math.max(document.documentElement.scrollHeight - window.innerHeight, 1);
        var pct = Math.min(100, Math.round((window.scrollY / docH) * 100));
        if (pct > state.maxScrollPct) state.maxScrollPct = pct;
        maybeEmitReadComplete();
      }, { passive: true });

      document.addEventListener("visibilitychange", function () {
        if (document.visibilityState === "hidden") pauseActiveTimer();
        else startActiveTimer();
      });
      window.addEventListener("blur", pauseActiveTimer);
      window.addEventListener("focus", startActiveTimer);

      if (typeof setInterval === "function" && !state.readCheckTimer) {
        state.readCheckTimer = setInterval(maybeEmitReadComplete, 5000);
      }

      window.addEventListener("pagehide", function () {
        flushRouteEngagement();
      });
    }
  }

  function normalizeE164Phone(raw) {
    if (!raw) return "";
    var s = String(raw).trim();
    if (!s) return "";
    var hasPlus = s.charAt(0) === "+";
    var digits = s.replace(/\D/g, "");
    if (!digits) return "";
    if (!hasPlus && digits.length === 10) digits = "1" + digits;
    var out = "+" + digits;
    return /^\+[1-9]\d{6,14}$/.test(out) ? out : "";
  }

  var LEGAL_TEXT_VERSION = "2026-04-v1";
  var REGIONAL_LEGAL_TEXTS = {
    GDPR: {
      optIn: "I freely give specific, informed, and unambiguous consent to process my contact and/or preference data solely for the selected purpose(s) listed on this form under the active privacy policy. I understand I may withdraw consent at any time without detriment via 1-click opt-out or Solana L1 Force-Revoke.",
      optOut: "Your GDPR consent has been withdrawn effective immediately. Any encrypted contact record is scheduled for permanent cryptographic erasure (Art. 17), downstream sub-processors have been notified to suppress this hashed identifier, and only a zero-PII revocation proof tombstone is retained."
    },
    CCPA: {
      optIn: "By checking this box, I affirmatively opt in to the collection and use of my information for the stated purpose(s). I acknowledge my CPRA rights to know, delete, correct, limit sensitive data use, and opt out of sale or sharing at any time without discrimination.",
      optOut: "Your CCPA/CPRA opt-out and deletion request is recorded effective immediately. Encrypted contact details have been erased, your hashed identifier is placed on the Open-Loop Suppression list across connected tools, and a zero-PII timestamped proof receipt has been issued."
    },
    TCPA: {
      optIn: "By checking this box, I provide prior express written consent to receive automated marketing or transactional SMS/text messages or calls at the phone number provided. Consent is not a condition of purchase. Message and data rates may apply. Reply STOP to revoke or HELP for help. Marketing sends are restricted to 8:00 AM–9:00 PM recipient local time.",
      optOut: "Your TCPA SMS/voice revocation (STOP / reassigned-number opt-out) is effective immediately. All automated marketing texts and calls to this hashed number are blocked across connected dialers and Twilio Send-Gates, and a zero-PII timestamped proof receipt has been recorded."
    },
    EU_AI_ACT: {
      optIn: "I explicitly authorize zero-PII, de-identified signals derived from my opted-in activity to be included in aggregated analytics or AI training lineage cohorts linked to a verifiable FTDP receipt root. No raw personal identifiers are disclosed to models or buyers, and I may exclude myself from all future training epochs at any time.",
      optOut: "Your EU AI Act / automated-processing opt-out is effective immediately. Your hashed identifier is excluded from all future verifiable training lineage epochs and Groth16 zero-PII audit proofs, with a permanent revocation root recorded for regulatory inspection."
    },
    GLOBAL: {
      optIn: "I clearly opt in to the processing described on this form for the selected purpose(s) only, backed by a timestamped cryptographic consent receipt. I can view, verify, or revoke this permission at any time with zero personal data shared publicly.",
      optOut: "Your opt-out and erasure request is recorded effective immediately. Connected platforms are instructed to suppress this hashed identifier, encrypted contact details are erased, and a zero-PII timestamped revocation receipt has been issued."
    }
  };

  function detectRegionJurisdiction(channel, purposes) {
    var ch = String(channel || "").toLowerCase();
    var pList = Array.isArray(purposes) ? purposes : [];
    var isSms = ch === "sms" || ch === "voice" || pList.indexOf("marketing_sms") !== -1 || pList.indexOf("voice_call") !== -1;
    var tz = "";
    try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || ""; } catch (_) {}
    if (tz.indexOf("Europe/") === 0 || tz === "Atlantic/Reykjavik") {
      return pList.indexOf("ai_training") !== -1 ? "EU_AI_ACT" : "GDPR";
    }
    if (isSms) return "TCPA";
    if (tz === "America/Los_Angeles") return "CCPA";
    return "GLOBAL";
  }

  function getLegalConsentText(jurisdiction, channel, purposes) {
    var raw = String(jurisdiction || "").trim().toUpperCase();
    var aliasMap = { "EU-GDPR": "GDPR", "EU_GDPR": "GDPR", "US-CA": "CCPA", "US-CPRA": "CCPA", "EU-AI-ACT": "EU_AI_ACT" };
    var mapped = Object.prototype.hasOwnProperty.call(aliasMap, raw) ? aliasMap[raw] : raw;
    var jur = (mapped && mapped !== "AUTO" && Object.prototype.hasOwnProperty.call(REGIONAL_LEGAL_TEXTS, mapped))
      ? mapped
      : detectRegionJurisdiction(channel, purposes);
    var entry = REGIONAL_LEGAL_TEXTS[jur] || REGIONAL_LEGAL_TEXTS.GLOBAL;
    return {
      jurisdiction: jur,
      version: LEGAL_TEXT_VERSION,
      optInText: entry.optIn,
      optOutText: entry.optOut
    };
  }

  var FTDP = {
    version: SNIPPET_VERSION,
    _normalizeE164Phone: normalizeE164Phone,
    getLegalConsentText: getLegalConsentText,
    _classifyFormFields: classifyFormFields,
    _extractSafeCookies: extractSafeCookies,
    _importPriorFirstPartyCookies: importPriorFirstPartyCookies,
    _resolveCookieBridgeHash: resolveCookieBridgeHash,
    _extractUtmParams: extractUtmParams,
    _sanitizeText: sanitizeText,
    _extractArticleContext: extractArticleContext,
    _classifyTrafficChannel: classifyTrafficChannel,
    importPriorCookies: function () {
      if (typeof document === "undefined") return null;
      var imported = importPriorFirstPartyCookies(document.cookie || "", state.allowedCookies);
      if (hasConsent() && state.endpoint && state.deploymentId && (imported.importedFieldCount > 0 || imported.hadPriorAnalyticsCookie || imported.priorTopics.length > 0)) {
        emitPriorCookieImportOnce();
      }
      return imported;
    },
    init: function (cfg) {
      var rawEndpoint = validateSnippetEndpoint(cfg.endpoint, "FTDP.init");
      state.endpoint = rawEndpoint;
      if (state.deploymentId !== (cfg.deploymentId || "")) {
        state.pageViewSent = false;
        state.bridgedUidHash = "";
        state.cookieBridgeProvider = "";
      }
      state.deploymentId = cfg.deploymentId || "";
      state.cookieBridge = cfg.cookieBridge !== false;
      state.namespace = cfg.namespace || (typeof location !== "undefined" && location.hostname) || "web";
      state.consentFlags = String(cfg.consentFlags || "0");
      if (cfg.userId) {
        state.userId = cfg.userId;
        state.explicitUserId = true;
        state.anonSessionPersisted = false;
        state.visitCount = 1;
        state.isReturningReader = false;
      } else {
        var anonSession = resolveFirstPartyAnonSession(hasConsent());
        state.userId = anonSession.anonId;
        state.explicitUserId = false;
        state.anonSessionPersisted = Boolean(anonSession.persisted);
        state.visitCount = anonSession.visitCount;
        state.isReturningReader = anonSession.isReturningReader;
      }
      state.payoutRail =
        cfg.payoutRail === "ethereum-usdc" || cfg.payoutRail === "solana-usdc" ? cfg.payoutRail : "";
      state.contributorWallet = cfg.contributorWallet || "";
      state.contributorSolanaWallet = cfg.contributorSolanaWallet || "";
      state.apiKey = cfg.apiKey || "";
      state.writeToken = typeof cfg.writeToken === "string" ? cfg.writeToken : "";
      state.piiFieldNames = Array.isArray(cfg.piiFieldNames) ? cfg.piiFieldNames : [];
      state.allowedCookies = Array.isArray(cfg.allowedCookies) ? cfg.allowedCookies : [];
      if (cfg.compliance && typeof cfg.compliance === "object") {
        if (typeof cfg.compliance.policyVersion === "string" && cfg.compliance.policyVersion.trim()) {
          state.compliance.policyVersion = sanitizeText(cfg.compliance.policyVersion.trim(), 32);
        }
        if (typeof cfg.compliance.policyHash === "string" && cfg.compliance.policyHash.trim()) {
          state.compliance.policyHash = cfg.compliance.policyHash.trim().toLowerCase();
        }
        if (typeof cfg.compliance.jurisdiction === "string" && cfg.compliance.jurisdiction.trim()) {
          state.compliance.jurisdiction = cfg.compliance.jurisdiction.trim().toUpperCase();
        }
        if (typeof cfg.compliance.defaultListSlug === "string" && cfg.compliance.defaultListSlug.trim()) {
          state.compliance.defaultListSlug = normalizeTopicSlug(cfg.compliance.defaultListSlug) || "default-contacts";
        }
      }
      if (cfg.autoCapture === true) {
        state.autoCapture = {
          pageViews: true,
          forms: true,
          clicks: true,
          cookies: true,
          scrollDepth: true,
          ecommerce: true,
          spaRoutes: true,
          articleMeta: true,
          outboundClicks: true,
          activeReadTime: true,
          searchQueries: true,
          sessionContext: true
        };
      } else if (cfg.autoCapture && typeof cfg.autoCapture === "object") {
        state.autoCapture = Object.assign(
          {
            pageViews: false,
            forms: false,
            clicks: false,
            cookies: false,
            scrollDepth: false,
            ecommerce: true,
            spaRoutes: true,
            articleMeta: true,
            outboundClicks: true,
            activeReadTime: true,
            searchQueries: true,
            sessionContext: true
          },
          cfg.autoCapture
        );
      }
      attachBrowserAutoCapture();
      notifyConsentListeners();
      return FTDP;
    },
    hasConsent: function (requiredMask) {
      return hasConsent(requiredMask);
    },
    /**
     * Gate third-party marketing/retargeting pixels (e.g., Google Ads, Meta, X, Reddit, TikTok)
     * behind an explicit FTDP consent bitmask — e.g. bit `8` (`AD_PERSONALIZATION`).
     * Fires immediately if already granted, or once when consent is later granted.
     * Returns an unsubscribe function.
     */
    onConsent: function (requiredMask, callback, opts) {
      if (typeof callback !== "function") {
        return function () {};
      }
      var mask = parseMaskBigInt(requiredMask);
      if (mask <= 0n) {
        return function () {};
      }
      var options = opts && typeof opts === "object" ? opts : {};
      var entry = {
        mask: mask,
        fn: callback,
        onRevoke: typeof options.onRevoke === "function" ? options.onRevoke : null,
        repeat: options.repeat === true,
        fired: false,
        lastGranted: false,
        removed: false
      };
      state.consentListeners.push(entry);
      if (hasConsent(mask)) {
        entry.lastGranted = true;
        entry.fired = true;
        try {
          callback({ consentFlags: String(state.consentFlags || "0"), requiredMask: mask.toString() });
        } catch (_) {}
      }
      return function () {
        entry.removed = true;
        var idx = state.consentListeners.indexOf(entry);
        if (idx !== -1) state.consentListeners.splice(idx, 1);
      };
    },
    setConsent: function (flagsBitmask) {
      state.consentFlags = String(flagsBitmask);
      if (hasConsent() && !state.explicitUserId && !state.anonSessionPersisted) {
        var anonSession = resolveFirstPartyAnonSession(true);
        state.userId = anonSession.anonId;
        state.anonSessionPersisted = Boolean(anonSession.persisted);
        state.visitCount = anonSession.visitCount;
        state.isReturningReader = anonSession.isReturningReader;
      }
      emitInitialPageView();
      notifyConsentListeners();
      return FTDP;
    },
    setContributorWallet: function (walletAddress, solanaAddress) {
      if (walletAddress !== undefined) state.contributorWallet = walletAddress || "";
      if (solanaAddress !== undefined) state.contributorSolanaWallet = solanaAddress || "";
      return FTDP;
    },
    track: function (eventName, anonPayload, piiPayload, dataId) {
      if (!hasConsent()) {
        return Promise.resolve({ accepted: false, skipped: true, reason: "no_consent" });
      }
      if (!piiPayload && typeof eventName === "string" && ECOMMERCE_EVENTS[eventName.trim().toLowerCase()]) {
        return emitEcommerceEvent(eventName, anonPayload, dataId);
      }
      return sendRecord(eventName, anonPayload, piiPayload, dataId);
    },
    trackEcommerce: function (eventName, payload, dataId) {
      return emitEcommerceEvent(eventName, payload, dataId);
    },
    trackStoryAction: function (actionName, payload, dataId) {
      if (!hasConsent()) {
        return Promise.resolve({ accepted: false, skipped: true, reason: "no_consent" });
      }
      var ctx = extractArticleContext();
      var enriched = Object.assign(
        {
          topic: ctx.topic,
          path: typeof location !== "undefined" ? location.pathname : "/",
          activeReadSeconds: getActiveReadSeconds()
        },
        payload || {}
      );
      if (typeof enriched.label === "string") {
        enriched.label = sanitizeText(enriched.label, 80);
      }
      if (typeof enriched.title === "string") {
        enriched.title = sanitizeText(enriched.title, 120);
      }
      return sendRecord(actionName || "story_action", enriched, undefined, dataId);
    },
    recordOptIn: async function (opts) {
      var o = opts && typeof opts === "object" ? opts : {};
      var rawEmail = typeof o.email === "string" ? o.email.trim().toLowerCase() : "";
      var e164Phone = typeof o.phone === "string" ? normalizeE164Phone(o.phone) : "";
      var rawExtId = typeof o.externalId === "string" ? o.externalId.trim() : "";
      var subjectHash =
        typeof o.subjectHash === "string" && /^0x[0-9a-fA-F]{64}$/.test(o.subjectHash.trim())
          ? o.subjectHash.trim().toLowerCase()
          : e164Phone && !rawEmail
          ? await sha256Hex(String(state.deploymentId || "") + ":phone:" + e164Phone)
          : await sha256Hex(String(state.deploymentId || "") + ":contact:" + (rawEmail || rawExtId || String(state.userId || "anonymous")));
      // Note: client-clock timestamp for UX/proof binding; server must record authoritative receipt time.
      var consentTimestampIso = new Date().toISOString();
      var consentTimestampSec = Math.floor(Date.now() / 1000);
      var policyVersion = sanitizeText(o.policyVersion || state.compliance.policyVersion || "2026-04", 32) || "2026-04";
      var rawJurOpt = String(o.jurisdiction || state.compliance.jurisdiction || "AUTO").trim().toUpperCase();
      var listSlug = normalizeTopicSlug(o.listSlug || state.compliance.defaultListSlug || "default-contacts") || "default-contacts";
      var purposesRaw = Array.isArray(o.purposes) && o.purposes.length > 0 ? o.purposes : [e164Phone && !rawEmail ? "marketing_sms" : "marketing_email"];
      var purposeSet = {};
      purposesRaw.forEach(function (p) {
        var clean = String(p || "").trim().toLowerCase();
        if (clean) purposeSet[clean] = true;
      });
      var sortedPurposes = Object.keys(purposeSet).sort();
      var rawChannel = typeof o.channel === "string" ? o.channel.trim().toLowerCase() : "";
      var channel = rawChannel === "email" || rawChannel === "sms" || rawChannel === "voice" || rawChannel === "web"
        ? rawChannel
        : (e164Phone && !rawEmail ? "sms" : (rawEmail ? "email" : "web"));
      var legalDisclosure = getLegalConsentText(rawJurOpt, channel, sortedPurposes);
      var jurisdiction = legalDisclosure.jurisdiction;
      var resolvedPolicyHash =
        typeof o.policyHash === "string" && /^0x[0-9a-fA-F]{64}$/.test(o.policyHash.trim())
          ? o.policyHash.trim().toLowerCase()
          : state.compliance.policyHash && /^0x[0-9a-fA-F]{64}$/.test(state.compliance.policyHash)
          ? state.compliance.policyHash
          : await sha256Hex(
              "ftdp:policy:" +
                String(state.deploymentId || "") +
                ":" +
                policyVersion +
                ":" +
                sanitizeText(o.evidenceText || "", 200)
            );
      var consentProofHash = await sha256Hex(
        "ftdp:compliance-optin:v1|" +
          String(state.deploymentId || "") +
          "|" +
          subjectHash +
          "|" +
          sortedPurposes.join(",") +
          "|" +
          policyVersion +
          "|" +
          resolvedPolicyHash +
          "|" +
          jurisdiction +
          "|" +
          consentTimestampIso
      );
      var payload = {
        deploymentId: state.deploymentId,
        subjectHash: subjectHash,
        purposes: sortedPurposes,
        jurisdiction: jurisdiction,
        channel: channel,
        policyVersion: policyVersion,
        policyHash: resolvedPolicyHash,
        listSlug: listSlug,
        legalBasis: String(o.legalBasis || "explicit_opt_in"),
        optInMethod: String(o.optInMethod || "api"),
        consentTimestampIso: consentTimestampIso,
        consentTimestampSec: consentTimestampSec,
        consentProofHash: consentProofHash,
        consentTextVersion: legalDisclosure.version,
        consentTextSnapshot: typeof o.consentTextSnapshot === "string" && o.consentTextSnapshot.trim() ? sanitizeText(o.consentTextSnapshot, 800) : legalDisclosure.optInText,
        snippetVersion: SNIPPET_VERSION
      };
      if (typeof o.quietHoursTimezone === "string" && o.quietHoursTimezone.trim()) {
        payload.quietHoursTimezone = o.quietHoursTimezone.trim().slice(0, 48);
      }
      if (typeof o.reassignedNumberCheckedAt === "string" && o.reassignedNumberCheckedAt.trim()) {
        payload.reassignedNumberCheckedAt = o.reassignedNumberCheckedAt.trim();
      }
      if (o.includeContact !== false && (rawEmail || (typeof o.name === "string" && o.name.trim()))) {
        payload.contactPayload = {};
        if (rawEmail) payload.contactPayload.email = rawEmail;
        if (typeof o.name === "string" && o.name.trim()) {
          payload.contactPayload.name = sanitizeText(o.name.trim(), 80);
        }
      }
      if (o.consentFlags !== undefined) {
        state.consentFlags = String(o.consentFlags);
        if (hasConsent() && !state.explicitUserId && !state.anonSessionPersisted) {
          var anonSession = resolveFirstPartyAnonSession(true);
          state.userId = anonSession.anonId;
          state.anonSessionPersisted = Boolean(anonSession.persisted);
          state.visitCount = anonSession.visitCount;
          state.isReturningReader = anonSession.isReturningReader;
        }
        emitInitialPageView();
        notifyConsentListeners();
      }
      var headers = { "Content-Type": "application/json" };
      if (state.apiKey) headers["x-ftdp-api-key"] = state.apiKey;
      if (state.writeToken) headers["x-ftdp-write-token"] = state.writeToken;
      var respData = {};
      if (state.endpoint && state.deploymentId) {
        var resp = await global.fetch(state.endpoint + "/v1/compliance/opt-ins", {
          method: "POST",
          headers: headers,
          body: JSON.stringify(payload),
          redirect: "error"
        });
        respData = await resp.json().catch(function () { return {}; });
        if (!resp.ok) {
          throw new Error(respData.error || ("Compliance opt-in failed (HTTP " + resp.status + ")"));
        }
      }
      return Object.assign({}, respData, {
        subjectHash: subjectHash,
        channel: channel,
        consentProofHash: consentProofHash,
        consentTimestampIso: consentTimestampIso,
        policyHash: resolvedPolicyHash
      });
    },
    recordRevocation: async function (opts) {
      var o = opts && typeof opts === "object" ? opts : {};
      var rawEmail = typeof o.email === "string" ? o.email.trim().toLowerCase() : "";
      var e164Phone = typeof o.phone === "string" ? normalizeE164Phone(o.phone) : "";
      var rawExtId = typeof o.externalId === "string" ? o.externalId.trim() : "";
      var subjectHash =
        typeof o.subjectHash === "string" && /^0x[0-9a-fA-F]{64}$/.test(o.subjectHash.trim())
          ? o.subjectHash.trim().toLowerCase()
          : e164Phone && !rawEmail
          ? await sha256Hex(String(state.deploymentId || "") + ":phone:" + e164Phone)
          : await sha256Hex(
              String(state.deploymentId || "") + ":contact:" + (rawEmail || rawExtId || String(state.userId || "anonymous"))
            );
      var revokePurposes = Array.isArray(o.purposes) ? o.purposes.map(function (p) { return String(p || "").trim().toLowerCase(); }).filter(Boolean) : [];
      var rawJurOpt = String(o.jurisdiction || state.compliance.jurisdiction || "AUTO").trim().toUpperCase();
      var revLegal = getLegalConsentText(rawJurOpt, o.channel || (e164Phone && !rawEmail ? "sms" : "email"), revokePurposes);
      var jurisdiction = revLegal.jurisdiction;
      var reason = sanitizeText(o.reason || "user_opt_out", 120);
      // Raw email & phone are NEVER transmitted on revocation — only subjectHash leaves the browser
      var payload = {
        deploymentId: state.deploymentId,
        subjectHash: subjectHash,
        purposes: revokePurposes,
        reason: reason,
        jurisdiction: jurisdiction,
        revocationTextVersion: revLegal.version,
        revocationTextSnapshot: typeof o.revocationTextSnapshot === "string" && o.revocationTextSnapshot.trim() ? sanitizeText(o.revocationTextSnapshot, 800) : revLegal.optOutText,
        revokedTimestampIso: new Date().toISOString()
      };
      if (typeof o.listSlug === "string" && o.listSlug.trim()) {
        payload.listSlug = normalizeTopicSlug(o.listSlug) || state.compliance.defaultListSlug;
      }
      if (revokePurposes.length === 0 || revokePurposes.indexOf("*") !== -1) {
        state.consentFlags = "0";
        notifyConsentListeners();
      }
      var headers = { "Content-Type": "application/json" };
      if (state.apiKey) headers["x-ftdp-api-key"] = state.apiKey;
      if (state.writeToken) headers["x-ftdp-write-token"] = state.writeToken;
      var respData = {};
      if (state.endpoint && state.deploymentId) {
        var resp = await global.fetch(state.endpoint + "/v1/compliance/revocations", {
          method: "POST",
          headers: headers,
          body: JSON.stringify(payload),
          redirect: "error"
        });
        respData = await resp.json().catch(function () { return {}; });
        if (!resp.ok) {
          throw new Error(respData.error || ("Compliance revocation failed (HTTP " + resp.status + ")"));
        }
      }
      return Object.assign({}, respData, {
        subjectHash: subjectHash,
        revoked: true
      });
    },
    checkSendGate: async function (opts) {
      var o = opts && typeof opts === "object" ? opts : {};
      var mode = o.mode === "blacklist" ? "blacklist" : "whitelist";
      var purpose = String(o.purpose || "marketing_email").trim().toLowerCase();
      var list = Array.isArray(o.subjectHashes) ? o.subjectHashes.slice() : [];
      if (typeof o.email === "string" && o.email.trim()) {
        list.push(await sha256Hex(String(state.deploymentId || "") + ":contact:" + o.email.trim().toLowerCase()));
      }
      if (typeof o.phone === "string" && o.phone.trim()) {
        var p = normalizeE164Phone(o.phone);
        if (p) list.push(await sha256Hex(String(state.deploymentId || "") + ":phone:" + p));
      }
      if (!state.endpoint || !state.deploymentId) {
        throw new Error("FTDP.checkSendGate: call FTDP.init({ endpoint, deploymentId }) first");
      }
      var body = {
        deploymentId: state.deploymentId,
        mode: mode,
        purpose: purpose,
        subjectHashes: list
      };
      if (typeof o.recipientHour === "number") body.recipientHour = o.recipientHour;
      if (typeof o.quietHoursTimezone === "string" && o.quietHoursTimezone.trim()) {
        body.quietHoursTimezone = o.quietHoursTimezone.trim();
      }
      var headers = { "Content-Type": "application/json" };
      if (state.apiKey) headers["x-ftdp-api-key"] = state.apiKey;
      if (state.writeToken) headers["x-ftdp-write-token"] = state.writeToken;
      var resp = await global.fetch(state.endpoint + "/v1/compliance/check", {
        method: "POST",
        headers: headers,
        body: JSON.stringify(body),
        redirect: "error"
      });
      var respData = await resp.json().catch(function () { return {}; });
      if (!resp.ok) {
        throw new Error(respData.error || ("Send-Gate check failed (HTTP " + resp.status + ")"));
      }
      return respData;
    },

    // Cookie-free first-party Context-Slot Auction lookup for Panorama & publisher ad slots
    getContextSlot: async function (opts) {
      var o = opts || {};
      var baseEndpoint = validateSnippetEndpoint(
        o.endpoint || state.endpoint || "https://ftdp-node-production.up.railway.app",
        "FTDP.getContextSlot"
      );
      var ctx = extractArticleContext();
      var topic = normalizeTopicSlug(o.topic || (ctx.topics && ctx.topics[0]) || "general-web") || "general-web";
      var params = ["topic=" + encodeURIComponent(topic)];
      if (o.unionId) params.push("unionId=" + encodeURIComponent(String(o.unionId)));
      if (o.cohortPass) params.push("cohortPass=" + encodeURIComponent(String(o.cohortPass)));
      if (typeof o.dwellSeconds === "number" && isFinite(o.dwellSeconds)) {
        params.push("dwellSeconds=" + Math.max(0, Math.round(o.dwellSeconds)));
      }
      if (typeof o.scrollPct === "number" && isFinite(o.scrollPct)) {
        params.push("scrollPct=" + Math.max(0, Math.min(100, Math.round(o.scrollPct))));
      }
      if (typeof o.interactions === "number" && isFinite(o.interactions)) {
        params.push("interactions=" + Math.max(0, Math.round(o.interactions)));
      }
      var resp = await global.fetch(baseEndpoint + "/v1/retargeting/context-slot?" + params.join("&"), {
        method: "GET",
        redirect: "error"
      });
      var data = await resp.json().catch(function () { return {}; });
      if (!resp.ok) {
        throw new Error(data.error || ("Context-slot lookup failed (HTTP " + resp.status + ")"));
      }
      return data;
    }
  };
  FTDP.trackEngagement = FTDP.trackStoryAction;
  FTDP.captureComplianceConsent = FTDP.recordOptIn;
  FTDP.revokeComplianceConsent = FTDP.recordRevocation;

  global.FTDP = FTDP;
})(typeof window !== "undefined" ? window : globalThis);
