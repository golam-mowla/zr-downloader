(() => {
  function hostIs(host, domain) {
    return host === domain || host.endsWith(`.${domain}`);
  }

  function canonicalFacebookVideoUrl(rawUrl) {
    try {
      const url = new URL(rawUrl);
      const host = url.hostname.toLowerCase().replace(/^www\./, "");
      if (hostIs(host, "fb.watch")) {
        return url.pathname.length > 1 ? `${url.origin}${url.pathname}` : "";
      }
      if (!hostIs(host, "facebook.com")) return "";

      const path = url.pathname.replace(/\/+$/, "") || "/";
      const supportedPath =
        /^\/(?:reel|reels|videos|watch|video\.php|share\/(?:v|r)|groups\/[^/]+\/(?:permalink|posts)|[^/]+\/videos)(?:\/|$)/i.test(path) ||
        /^\/story\.php$/i.test(path);
      const hasVideoId = url.searchParams.has("v") || url.searchParams.has("story_fbid");
      if (!supportedPath || (/^\/(?:watch|video\.php|story\.php)$/i.test(path) && !hasVideoId)) return "";

      // Keep identifiers needed by watch/video.php/story.php; remove tracking parameters.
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
      const url = new URL(rawUrl);
      const host = url.hostname.toLowerCase().replace(/^www\./, "");
      if (!hostIs(host, "instagram.com")) return "";
      const match = url.pathname.match(/^\/(?:reel|reels|p|tv)\/([^/?#]+)/i);
      return match ? `${url.origin}/${url.pathname.split("/").filter(Boolean).slice(0, 2).join("/")}/` : "";
    } catch {
      return "";
    }
  }

  function resolveVideoPageUrl(platform, currentUrl, candidateUrls = []) {
    const canonicalize = platform === "facebook" ? canonicalFacebookVideoUrl : canonicalInstagramVideoUrl;
    return canonicalize(currentUrl) || candidateUrls.map(canonicalize).find(Boolean) || "";
  }

  const api = Object.freeze({
    canonicalFacebookVideoUrl,
    canonicalInstagramVideoUrl,
    resolveVideoPageUrl,
  });
  globalThis.ZRMediaTargetUtils = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})();
