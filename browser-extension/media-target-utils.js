// ZR Downloader - Canonical Social Video Permalink & Title Utilities
(() => {
  function hostIs(host, domain) {
    return host === domain || host.endsWith(`.${domain}`);
  }

  function unwrapRedirectUrl(rawUrl) {
    try {
      const url = new URL(rawUrl);
      const host = url.hostname.toLowerCase().replace(/^www\./, "");
      if ((host === "l.facebook.com" || host === "lm.facebook.com") && url.pathname === "/l.php") {
        const inner = url.searchParams.get("u");
        if (inner && /^https?:\/\//i.test(inner)) return inner;
      }
      if (host === "l.instagram.com" && url.searchParams.get("u")) {
        const inner = url.searchParams.get("u");
        if (inner && /^https?:\/\//i.test(inner)) return inner;
      }
    } catch {}
    return rawUrl;
  }

  function canonicalFacebookVideoUrl(rawUrl) {
    try {
      const unwrapped = unwrapRedirectUrl(rawUrl);
      const url = new URL(unwrapped);
      const host = url.hostname.toLowerCase().replace(/^www\./, "");
      if (hostIs(host, "fb.watch")) {
        return url.pathname.replace(/\/+$/, "").length > 1
          ? `${url.origin}${url.pathname.replace(/\/+$/, "")}/`
          : "";
      }
      if (!hostIs(host, "facebook.com")) return "";

      const path = url.pathname.replace(/\/+$/, "") || "/";
      const hasVideoId = Boolean(url.searchParams.get("v") || url.searchParams.get("story_fbid"));
      const supportedPath =
        /^\/(?:reel|reels|videos|watch|video\.php|share\/(?:v|r)|groups\/[^/]+\/(?:permalink|posts)|[^/]+\/(?:videos|posts))(?:\/|$)/i.test(
          path
        ) || /^\/story\.php$/i.test(path);

      if (!supportedPath) return "";
      if (/^\/(?:watch|video\.php|story\.php)$/i.test(path) && !hasVideoId) return "";

      const kept = new URLSearchParams();
      for (const key of ["v", "story_fbid", "id"]) {
        const value = url.searchParams.get(key);
        if (value) kept.set(key, value);
      }
      const query = kept.toString();
      return `${url.origin}${path}${query ? `?${query}` : ""}`;
    } catch {
      return "";
    }
  }

  function canonicalInstagramVideoUrl(rawUrl) {
    try {
      const unwrapped = unwrapRedirectUrl(rawUrl);
      const url = new URL(unwrapped);
      const host = url.hostname.toLowerCase().replace(/^www\./, "");
      if (!hostIs(host, "instagram.com")) return "";
      const parts = url.pathname.split("/").filter(Boolean);
      if (parts.length < 2) return "";
      if (/^(?:reel|reels|p|tv)$/i.test(parts[0])) {
        return `${url.origin}/${parts[0].toLowerCase()}/${parts[1]}/`;
      }
      if (parts[0].toLowerCase() === "stories" && parts.length >= 3) {
        return `${url.origin}/stories/${parts[1]}/${parts[2]}/`;
      }
      return "";
    } catch {
      return "";
    }
  }

  function canonicalTwitterVideoUrl(rawUrl) {
    try {
      const url = new URL(rawUrl);
      const host = url.hostname.toLowerCase().replace(/^www\./, "");
      if (!hostIs(host, "twitter.com") && !hostIs(host, "x.com")) return "";
      const m = url.pathname.match(/^\/([^/]+)\/status\/(\d+)/i);
      return m ? `https://x.com/${m[1]}/status/${m[2]}` : "";
    } catch {
      return "";
    }
  }

  function canonicalRedditVideoUrl(rawUrl) {
    try {
      const url = new URL(rawUrl);
      const host = url.hostname.toLowerCase().replace(/^www\./, "");
      if (!hostIs(host, "reddit.com")) return "";
      const m = url.pathname.match(/^(\/(?:r|u|user)\/[^/]+\/comments\/[^/]+(?:\/[^/]+)?)/i);
      return m ? `https://www.reddit.com${m[1]}/` : "";
    } catch {
      return "";
    }
  }

  function resolveVideoPageUrl(platform, currentUrl, candidateUrls = []) {
    const fn =
      platform === "facebook"
        ? canonicalFacebookVideoUrl
        : platform === "instagram"
        ? canonicalInstagramVideoUrl
        : platform === "twitter"
        ? canonicalTwitterVideoUrl
        : platform === "reddit"
        ? canonicalRedditVideoUrl
        : null;
    if (!fn) return "";
    return fn(currentUrl) || candidateUrls.map(fn).find(Boolean) || "";
  }

  function isGenericPlatformTitle(raw) {
    const t = String(raw || "")
      .replace(/\.[a-z0-9]{2,5}$/i, "")
      .trim();
    return (
      !t ||
      /^(facebook|facebook watch|facebook video|watch|reels|instagram|instagram video|tiktok|tiktok video|x|x video|twitter|reddit|reddit video|video|untitled media|home|log in or sign up to view|video by .+|.+ - instagram video|.+ - facebook video)$/i.test(
        t
      )
    );
  }

  function sanitizeFilenameBase(raw) {
    return String(raw || "")
      .replace(/[\x00-\x1f\x7f]/g, "")
      .replace(/[\\/:*?"<>|]/g, "_")
      .replace(/\s+/g, " ")
      .replace(/^[.\s]+|[.\s]+$/g, "")
      .trim();
  }

  function cleanSocialTitle(raw, fallbackName = "") {
    if (!raw) return fallbackName;
    let t = String(raw)
      .replace(/^\(\d+\+?\)\s*/i, "")
      .replace(/^\d+(?:[.,]\d+)?[KMB]?\s+views\s*[·|]\s*\d+(?:[.,]\d+)?[KMB]?\s+reactions?\s*\|\s*/i, "")
      .replace(/^\d+(?:[.,]\d+)?[KMB]?\s+views\s*\|\s*/i, "")
      .replace(/ - Kick$/i, "")
      .replace(/ \| Instagram$/i, "")
      .replace(/ • Instagram photos and videos$/i, "")
      .replace(/ \/ X$/i, "")
      .replace(/ on X$/i, "")
      .replace(/ \| Facebook$/i, "")
      .replace(/ \| TikTok$/i, "")
      .replace(/ : r\/.+$/i, "")
      .replace(/ - Reddit$/i, "")
      .replace(/\s*\.\.\.\s*more$/i, "")
      .replace(/\s+/g, " ")
      .trim();

    if (isGenericPlatformTitle(t)) {
      return fallbackName;
    }

    t = sanitizeFilenameBase(t);
    if (!t || isGenericPlatformTitle(t)) {
      return fallbackName;
    }

    const chars = Array.from(t);
    if (chars.length > 90) {
      t = chars.slice(0, 90).join("").replace(/[. _]+$/g, "").trim();
    }
    return t || fallbackName;
  }

  const api = Object.freeze({
    canonicalFacebookVideoUrl,
    canonicalInstagramVideoUrl,
    canonicalTwitterVideoUrl,
    canonicalRedditVideoUrl,
    resolveVideoPageUrl,
    isGenericPlatformTitle,
    sanitizeFilenameBase,
    cleanSocialTitle,
  });

  globalThis.ZRMediaTargetUtils = api;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})();
