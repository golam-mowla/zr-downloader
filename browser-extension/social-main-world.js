// ZR Downloader - Social Media Main World Helper (Facebook & Instagram only)
// Reads per-video permalink, video ID, title, and direct progressive HD/SD streams from React fiber props
// without crossing into neighboring feed posts.
(() => {
  if (typeof window !== "undefined" && window.__zrSocialMainLoaded) return;
  if (typeof window !== "undefined") window.__zrSocialMainLoaded = true;

  const pickFbVideoId = (o) => {
    if (!o || typeof o !== "object") return "";
    const id = o.videoFBID || o.videoID || o.videoId || o.video_id;
    return /^\d{8,}$/.test(String(id || "")) ? String(id) : "";
  };

  function truncateUnicode(raw, maxLen = 90) {
    const clean = String(raw || "").replace(/\s+/g, " ").trim();
    const chars = Array.from(clean);
    if (chars.length <= maxLen) return clean;
    return chars.slice(0, maxLen).join("").replace(/[. ]+$/g, "").trim();
  }

  function isGenericTitle(t) {
    return /^(facebook|facebook watch|facebook video|watch|reels|instagram|instagram video|video|home)$/i.test(
      String(t || "").trim()
    );
  }

  function extractFromVideo(vid, locHost) {
    const out = {
      postUrl: "",
      videoId: "",
      title: "",
      hdUrl: "",
      sdUrl: "",
      thumbnail: "",
      versions: [],
    };
    if (!vid) return out;

    const host = (locHost || (typeof window !== "undefined" && window.location && window.location.hostname) || "").toLowerCase();
    const isFb = host.includes("facebook.com") || host.includes("fb.watch");
    const isIg = host.includes("instagram.com");
    if (!isFb && !isIg) return out;

    const visited = new Set();
    let inspectedObjects = 0;

    function checkUrlCandidate(val) {
      if (typeof val !== "string" || !val.startsWith("http")) return;
      if (isFb) {
        if (
          !out.postUrl &&
          /facebook\.com\/(?:[^/]+\/(?:videos|posts)\/|reel\/\d+|reels\/\d+|watch\/?\?.*v=\d+|video\.php\?.*v=\d+|share\/[vr]\/|groups\/[^/]+\/(?:permalink|posts)\/)/i.test(
            val
          )
        ) {
          out.postUrl = val.split("&__cft__")[0].split("?__cft__")[0];
        }
      }
    }

    function scanObj(obj, depth) {
      if (!obj || typeof obj !== "object" || depth > 4 || inspectedObjects > 240) return;
      if (visited.has(obj)) return;
      if (typeof Node !== "undefined" && obj instanceof Node) return;
      if (typeof Window !== "undefined" && obj instanceof Window) return;
      visited.add(obj);
      inspectedObjects++;

      if (Array.isArray(obj)) {
        for (let i = 0; i < Math.min(obj.length, 15); i++) {
          scanObj(obj[i], depth + 1);
        }
        return;
      }

      if (isFb) {
        if (!out.videoId) {
          const id =
            pickFbVideoId(obj) ||
            pickFbVideoId(obj.videoData) ||
            pickFbVideoId(obj.video) ||
            pickFbVideoId(obj.coreVideoPlayerMetaData);
          if (id) out.videoId = id;
        }
        for (const k of ["permalink_url", "wwwURL", "shareable_url", "url"]) {
          if (typeof obj[k] === "string") checkUrlCandidate(obj[k]);
        }
        for (const k of ["browser_native_hd_url", "playable_url_quality_hd", "hd_src_no_ratelimit", "hd_src"]) {
          if (!out.hdUrl && typeof obj[k] === "string" && obj[k].startsWith("http")) {
            out.hdUrl = obj[k];
          }
        }
        for (const k of ["browser_native_sd_url", "playable_url", "sd_src_no_ratelimit", "sd_src"]) {
          if (!out.sdUrl && typeof obj[k] === "string" && obj[k].startsWith("http")) {
            out.sdUrl = obj[k];
          }
        }
        if (!out.title) {
          const t =
            (typeof obj.video_title === "string" && obj.video_title) ||
            (typeof obj.title === "string" && obj.title) ||
            (typeof obj.name === "string" && obj.name) ||
            (obj.message && typeof obj.message.text === "string" && obj.message.text) ||
            (typeof obj.caption === "string" && obj.caption) ||
            (typeof obj.description === "string" && obj.description) ||
            (obj.story && obj.story.message && typeof obj.story.message.text === "string" && obj.story.message.text);
          if (t && t.trim().length > 2 && !isGenericTitle(t)) {
            out.title = truncateUnicode(t, 90);
          }
        }
      }

      if (isIg) {
        const code = obj.code || obj.shortcode;
        if (!out.postUrl && typeof code === "string" && /^[A-Za-z0-9_-]{6,20}$/.test(code)) {
          const seg = obj.product_type === "feed" ? "p" : "reel";
          out.postUrl = `https://www.instagram.com/${seg}/${code}/`;
        }
        if (!out.title) {
          const cap =
            (obj.caption && typeof obj.caption.text === "string" && obj.caption.text) ||
            (typeof obj.accessibility_caption === "string" && obj.accessibility_caption);
          if (cap && cap.trim().length > 2 && !isGenericTitle(cap)) {
            const user = obj.user && typeof obj.user.username === "string" ? obj.user.username : "";
            const cleanCap = truncateUnicode(cap, 70);
            out.title = user ? `${user} - ${cleanCap}` : cleanCap;
          }
        }
        if (out.versions.length === 0 && Array.isArray(obj.video_versions)) {
          for (const v of obj.video_versions) {
            if (v && typeof v.url === "string" && v.url.startsWith("http")) {
              const vw = Number(v.width) || 0;
              const vh = Number(v.height) || 0;
              const minDim = vw > 0 && vh > 0 ? Math.min(vw, vh) : Math.max(vw, vh);
              const qLabel =
                minDim >= 1080 ? "1080p HD" : minDim >= 720 ? "720p HD" : minDim > 0 ? `${minDim}p` : "HD";
              out.versions.push({
                url: v.url,
                width: vw,
                height: vh,
                quality: qLabel,
              });
            }
          }
        }
      }

      const keys = Object.keys(obj);
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        if (k === "children" || k === "_owner" || k === "return" || k === "alternate" || k === "stateNode") continue;
        try {
          const v = obj[k];
          if (v && typeof v === "object") {
            scanObj(v, depth + 1);
          } else if (typeof v === "string" && k.toLowerCase().includes("url")) {
            checkUrlCandidate(v);
          }
        } catch {}
        if (inspectedObjects > 240) break;
      }
    }

    function inspectElementReact(el, maxFiberSteps) {
      if (!el || inspectedObjects > 400) return;
      let keys = [];
      try {
        keys = Object.keys(el);
      } catch {}
      for (const k of keys) {
        if (k.startsWith("__reactProps$") || k.startsWith("__reactEventHandlers$")) {
          try {
            scanObj(el[k], 0);
          } catch {}
        } else if (k.startsWith("__reactFiber$") || k.startsWith("__reactInternalInstance$")) {
          try {
            let fiber = el[k];
            let fStep = 0;
            while (fiber && fStep < maxFiberSteps && inspectedObjects <= 400) {
              if (fiber.memoizedProps) scanObj(fiber.memoizedProps, 0);
              if (fiber.pendingProps && fiber.pendingProps !== fiber.memoizedProps) {
                scanObj(fiber.pendingProps, 0);
              }
              fiber = fiber.return;
              fStep++;
            }
          } catch {}
        }
      }
    }

    // Walk DOM element and ancestors within the single post card only
    let cur = vid;
    let domDepth = 0;
    let singleCard = null;
    while (cur && domDepth < 26 && inspectedObjects <= 400) {
      if (domDepth > 0 && cur.getAttribute) {
        const role = cur.getAttribute("role");
        if (role === "feed" || role === "main" || cur.tagName === "MAIN") break;
      }
      if (domDepth > 0 && cur.querySelectorAll && cur.querySelectorAll("video").length > 1) {
        break;
      }
      if (cur.getAttribute) {
        const role = cur.getAttribute("role");
        if (role === "article" || role === "dialog" || cur.tagName === "ARTICLE") {
          singleCard = cur;
        }
      }

      inspectElementReact(cur, 40);
      if (out.postUrl && out.title && (out.hdUrl || out.versions.length > 0)) break;
      cur = cur.parentElement;
      domDepth++;
    }

    // Unplayed Facebook feed cards often place videoID/permalink on the card's play button or timestamp link fiber
    if (isFb && singleCard && (!out.postUrl || !out.videoId) && singleCard.querySelectorAll) {
      try {
        const wrappers = singleCard.querySelectorAll("div[role='button'], a[role='link'], a[href], div[role='presentation']");
        for (let i = 0; i < Math.min(wrappers.length, 35); i++) {
          if (inspectedObjects > 400) break;
          inspectElementReact(wrappers[i], 12);
          if (out.postUrl && out.videoId && out.title) break;
        }
      } catch {}
    }

    if (isFb && !out.postUrl && out.videoId) {
      out.postUrl = `https://www.facebook.com/watch/?v=${out.videoId}`;
    }

    return out;
  }

  if (typeof window !== "undefined") {
    window.addEventListener("ZR_REQUEST_SOCIAL_DATA", () => {
      let data = null;
      try {
        const target = document.querySelector('video[data-zr-target="1"]');
        if (target) {
          target.removeAttribute("data-zr-target");
          data = extractFromVideo(target);
        }
      } catch {}
      window.dispatchEvent(new CustomEvent("ZR_RESPONSE_SOCIAL_DATA", { detail: data }));
    });
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = { extractFromVideo };
  }
})();
