// ZR Downloader - Social Media Main World Helper (Facebook & Instagram only)
// Safely reads video post permalink, title, and direct HD/SD stream metadata from React props.
(() => {
  if (window.__zrSocialMainLoaded) return;
  window.__zrSocialMainLoaded = true;

  function extractFromVideo(vid) {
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

    const host = (window.location.hostname || "").toLowerCase();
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
          /facebook\.com\/(?:[^/]+\/videos\/\d+|reel\/\d+|watch\/?\?.*v=\d+|share\/[vr]\/|[^/]+\/posts\/)/i.test(val)
        ) {
          out.postUrl = val.split("&__cft__")[0].split("?__cft__")[0];
        }
      }
    }

    function pickFbVideoId(o) {
      if (!o || typeof o !== "object") return "";
      const id = o.videoFBID || o.videoID || o.videoId || o.video_id;
      return /^\d{8,}$/.test(String(id || "")) ? String(id) : "";
    }

    function scanObj(obj, depth) {
      if (!obj || typeof obj !== "object" || depth > 4 || inspectedObjects > 220) return;
      if (visited.has(obj)) return;
      if (obj instanceof Node || obj instanceof Window) return;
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
        if (!out.hdUrl && typeof obj.browser_native_hd_url === "string" && obj.browser_native_hd_url.startsWith("http")) {
          out.hdUrl = obj.browser_native_hd_url;
        }
        if (!out.hdUrl && typeof obj.playable_url_quality_hd === "string" && obj.playable_url_quality_hd.startsWith("http")) {
          out.hdUrl = obj.playable_url_quality_hd;
        }
        if (!out.sdUrl && typeof obj.browser_native_sd_url === "string" && obj.browser_native_sd_url.startsWith("http")) {
          out.sdUrl = obj.browser_native_sd_url;
        }
        if (!out.sdUrl && typeof obj.playable_url === "string" && obj.playable_url.startsWith("http")) {
          out.sdUrl = obj.playable_url;
        }
        if (!out.title) {
          const t =
            (typeof obj.video_title === "string" && obj.video_title) ||
            (typeof obj.name === "string" && obj.name) ||
            (obj.message && typeof obj.message.text === "string" && obj.message.text) ||
            (obj.story && obj.story.message && typeof obj.story.message.text === "string" && obj.story.message.text);
          if (t && t.trim().length > 2 && !/^facebook$/i.test(t.trim())) {
            out.title = t.replace(/\s+/g, " ").trim().slice(0, 100);
          }
        }
      }

      if (isIg) {
        const code = obj.code || obj.shortcode;
        if (!out.postUrl && typeof code === "string" && /^[A-Za-z0-9_-]{6,20}$/.test(code)) {
          out.postUrl = `https://www.instagram.com/reel/${code}/`;
        }
        if (!out.title) {
          const cap =
            (obj.caption && typeof obj.caption.text === "string" && obj.caption.text) ||
            (typeof obj.accessibility_caption === "string" && obj.accessibility_caption);
          if (cap && cap.trim().length > 2) {
            const user = obj.user && typeof obj.user.username === "string" ? obj.user.username : "";
            const cleanCap = cap.replace(/\s+/g, " ").trim().slice(0, 75);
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
        if (inspectedObjects > 220) break;
      }
    }

    // Walk DOM element and ancestors for React fiber/props
    let cur = vid;
    let domDepth = 0;
    while (cur && domDepth < 14 && inspectedObjects <= 220) {
      let keys = [];
      try {
        keys = Object.keys(cur);
      } catch {}
      for (const k of keys) {
        if (k.startsWith("__reactProps$") || k.startsWith("__reactEventHandlers$")) {
          try { scanObj(cur[k], 0); } catch {}
        } else if (k.startsWith("__reactFiber$") || k.startsWith("__reactInternalInstance$")) {
          try {
            let fiber = cur[k];
            let fStep = 0;
            while (fiber && fStep < 28 && inspectedObjects <= 220) {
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
      if (out.postUrl && out.title && (out.hdUrl || out.versions.length > 0)) break;
      cur = cur.parentElement;
      domDepth++;
    }

    if (isFb && !out.postUrl && out.videoId) {
      out.postUrl = `https://www.facebook.com/watch/?v=${out.videoId}`;
    }

    return out;
  }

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
})();
