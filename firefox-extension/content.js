// ZR Downloader - Media Overlay Grabber
// Seamless video detection across YouTube, Instagram, Facebook, Kick, Twitch, TikTok, Twitter, and ANY HTML5 video website.

(() => {
  let lastRightClickedElement = null;
  let lastDetectedMediaUrl = null;
  let activeGrabberButton = null;
  let activeDropdown = null;
  let currentTargetVideo = null;
  let currentTargetContainer = null;
  let hideTimer = null;
  let isPermanentlyDismissed = false;
  let cachedLowDiskSpace = false;

  try {
    if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local) {
      chrome.storage.local.get(["lowDiskSpace"], (st) => {
        if (st && st.lowDiskSpace !== undefined) {
          cachedLowDiskSpace = Boolean(st.lowDiskSpace);
        }
      });
      if (chrome.storage.onChanged) {
        chrome.storage.onChanged.addListener((changes, area) => {
          if (area === "local" && changes && changes.lowDiskSpace) {
            cachedLowDiskSpace = Boolean(changes.lowDiskSpace.newValue);
          }
        });
      }
    }
  } catch (e) {}

  // Firefox MV2 fallback: inject MAIN world helpers (MV3 uses manifest world:MAIN)
  try {
    const hn = window.location.hostname;
    const isYtHost = hn.includes("youtube.com") || hn.includes("youtu.be");
    const isSocialHost =
      hn.includes("facebook.com") ||
      hn.includes("fb.watch") ||
      hn.includes("instagram.com");
    const mv =
      typeof chrome !== "undefined" &&
      chrome.runtime &&
      chrome.runtime.getManifest &&
      chrome.runtime.getManifest().manifest_version;
    if (isYtHost && mv === 2 && !document.getElementById("zr-yt-main-injected")) {
      const s = document.createElement("script");
      s.id = "zr-yt-main-injected";
      s.src = chrome.runtime.getURL("yt-main-world.js");
      s.onload = () => s.remove();
      (document.head || document.documentElement).appendChild(s);
    }
    if (isSocialHost && mv === 2 && !document.getElementById("zr-social-main-injected")) {
      const s = document.createElement("script");
      s.id = "zr-social-main-injected";
      s.src = chrome.runtime.getURL("social-main-world.js");
      s.onload = () => s.remove();
      (document.head || document.documentElement).appendChild(s);
    }
  } catch (e) {}

  // Cached YouTube data from MAIN world helper (yt-main-world.js)
  let lastYouTubeData = null;

  window.addEventListener("ZR_RESPONSE_YT_DATA", (e) => {
    if (e && e.detail) {
      lastYouTubeData = e.detail;
    }
  });

  function requestYouTubeData() {
    window.dispatchEvent(new CustomEvent("ZR_REQUEST_YT_DATA"));
  }

  async function getYouTubeDataWithTimeout(timeoutMs = 150) {
    if (lastYouTubeData && lastYouTubeData.qualities && lastYouTubeData.qualities.length > 0) {
      return lastYouTubeData;
    }
    return new Promise((resolve) => {
      let done = false;
      const handler = (e) => {
        if (done) return;
        if (e && e.detail) {
          done = true;
          window.removeEventListener("ZR_RESPONSE_YT_DATA", handler);
          lastYouTubeData = e.detail;
          resolve(e.detail);
        }
      };
      window.addEventListener("ZR_RESPONSE_YT_DATA", handler);
      window.dispatchEvent(new CustomEvent("ZR_REQUEST_YT_DATA"));
      setTimeout(() => {
        if (!done) {
          done = true;
          window.removeEventListener("ZR_RESPONSE_YT_DATA", handler);
          resolve(lastYouTubeData || parseYouTubeFromDom());
        }
      }, timeoutMs);
    });
  }

  function getSocialDataWithTimeout(vid, timeoutMs = 80) {
    return new Promise((resolve) => {
      if (!vid) {
        resolve(null);
        return;
      }
      const hn = (window.location.hostname || "").toLowerCase();
      if (!hn.includes("facebook.com") && !hn.includes("fb.watch") && !hn.includes("instagram.com")) {
        resolve(null);
        return;
      }
      let done = false;
      const handler = (e) => {
        if (done) return;
        done = true;
        window.removeEventListener("ZR_RESPONSE_SOCIAL_DATA", handler);
        resolve((e && e.detail) || null);
      };
      window.addEventListener("ZR_RESPONSE_SOCIAL_DATA", handler);
      try {
        document.querySelectorAll('video[data-zr-target="1"]').forEach((n) => n.removeAttribute("data-zr-target"));
        vid.setAttribute("data-zr-target", "1");
      } catch {}
      window.dispatchEvent(new CustomEvent("ZR_REQUEST_SOCIAL_DATA"));
      setTimeout(() => {
        if (!done) {
          done = true;
          window.removeEventListener("ZR_RESPONSE_SOCIAL_DATA", handler);
          try { vid.removeAttribute("data-zr-target"); } catch {}
          resolve(null);
        }
      }, timeoutMs);
    });
  }

  // Synchronous fallback: parse ytInitialPlayerResponse directly from DOM script tags
  function parseYouTubeFromDom() {
    try {
      for (const s of document.scripts) {
        if (s.textContent && s.textContent.includes("ytInitialPlayerResponse")) {
          const m = s.textContent.match(/ytInitialPlayerResponse\s*=\s*({.+?});/);
          if (m) {
            const resp = JSON.parse(m[1]);
            if (resp) {
              const qualities = new Set();
              const allStreams = [
                ...(resp.streamingData?.formats || []),
                ...(resp.streamingData?.adaptiveFormats || []),
              ];
              for (const fmt of allStreams) {
                if (fmt.qualityLabel) qualities.add(fmt.qualityLabel.trim());
              }
              const subtitles = [];
              const tracks =
                resp.captions?.playerCaptionsTracklistRenderer?.captionTracks || [];
              for (const tr of tracks) {
                if (!tr.baseUrl) continue;
                subtitles.push({
                  name:
                    tr.name?.simpleText ||
                    tr.name?.runs?.[0]?.text ||
                    tr.languageCode ||
                    "Subtitle",
                  languageCode: tr.languageCode || "en",
                  baseUrl: tr.baseUrl,
                });
              }
              const thumbs = resp.videoDetails?.thumbnail?.thumbnails || [];
              const bestThumbnail =
                thumbs.length > 0 ? thumbs[thumbs.length - 1].url : "";
              const title =
                resp.videoDetails?.title ||
                document.title.replace(/ - YouTube$/, "").trim();
              const duration =
                parseInt(resp.videoDetails?.lengthSeconds, 10) || 0;
              return {
                title,
                duration,
                qualities: Array.from(qualities),
                subtitles,
                thumbnail: bestThumbnail,
                videoId: resp.videoDetails?.videoId || "",
              };
            }
          }
        }
      }
    } catch (e) {}
    return null;
  }

  function stripRangeParams(rawUrl) {
    if (!rawUrl || typeof rawUrl !== "string") return rawUrl;
    try {
      const u = new URL(rawUrl);
      let changed = false;
      if (u.searchParams.has("bytestart") || u.searchParams.has("byteend")) {
        u.searchParams.delete("bytestart");
        u.searchParams.delete("byteend");
        changed = true;
      }
      if (u.searchParams.has("range")) {
        u.searchParams.delete("range");
        changed = true;
      }
      return changed ? u.toString() : rawUrl;
    } catch (e) {
      return rawUrl;
    }
  }

  function isValidDownloadUrl(url) {
    if (!url || typeof url !== "string") return false;
    const clean = url.trim();
    if (
      clean.startsWith("blob:") ||
      clean.startsWith("data:") ||
      clean.startsWith("javascript:")
    ) {
      return false;
    }
    return clean.startsWith("http://") || clean.startsWith("https://");
  }

  function getShortTitle(str, maxLen = 28) {
    if (!str) return "Video";
    const clean = str.replace(/\s+/g, " ").trim();
    if (clean.length <= maxLen) return clean;
    return clean.slice(0, maxLen).trim() + "...";
  }

  function formatBytes(bytes) {
    if (!bytes || bytes <= 0) return "";
    const mb = bytes / (1024 * 1024);
    if (mb >= 1024) return `${(mb / 1024).toFixed(2)} GB`;
    return `${mb.toFixed(1)} MB`;
  }

  function sortQualities(qualitiesList) {
    function getQualityWeight(q) {
      if (!q) return 0;
      const m = q.match(/(\d+)p/);
      let val = m ? parseInt(m[1], 10) : 0;
      if (q.includes("2160") || q.includes("4K")) val = 2160;
      else if (q.includes("1440") || q.includes("2K")) val = 1440;
      else if (q.includes("1080")) val = 1080;
      else if (q.includes("720")) val = 720;
      else if (q.includes("480")) val = 480;
      else if (q.includes("360")) val = 360;
      else if (q.includes("240")) val = 240;
      else if (q.includes("144")) val = 144;
      if (/premium/i.test(q)) val += 0.8;
      else if (q.includes("60") || q.includes("50")) val += 0.5;
      return val;
    }
    return [...qualitiesList].sort((a, b) => getQualityWeight(b) - getQualityWeight(a));
  }

  // Right-click media URL tracker
  document.addEventListener(
    "contextmenu",
    (e) => {
      lastRightClickedElement = e.target;
      lastDetectedMediaUrl = extractMediaTarget(e.target).url;
    },
    true
  );

  document.addEventListener(
    "mousedown",
    (e) => {
      if (e.button === 2) {
        lastRightClickedElement = e.target;
        lastDetectedMediaUrl = extractMediaTarget(e.target).url;
      }
      // Dismiss dropdown when clicking outside
      if (
        activeDropdown &&
        !activeDropdown.contains(e.target) &&
        (!activeGrabberButton || !activeGrabberButton.contains(e.target))
      ) {
        hideDropdown();
      }
    },
    true
  );

  // Intercept click on magnet: and .torrent links to trigger ZR Downloader Torrent Engine
  document.addEventListener(
    "click",
    (e) => {
      const anchor = e.target.closest("a");
      if (!anchor || !anchor.href) return;
      const href = anchor.href.trim();
      if (href.startsWith("magnet:")) {
        e.preventDefault();
        e.stopPropagation();
        showToast(
          "ZR Downloader 🚀",
          "Adding magnet link to ZR Downloader Torrent engine...",
          "info"
        );
        chrome.runtime.sendMessage({
          action: "SEND_TO_ZR",
          url: href,
          isTorrent: true,
          autoStart: false,
        });
        return;
      }
      if (
        href.toLowerCase().endsWith(".torrent") ||
        href.toLowerCase().includes(".torrent?")
      ) {
        e.preventDefault();
        e.stopPropagation();
        showToast(
          "ZR Downloader 🚀",
          "Adding .torrent file to ZR Downloader Torrent engine...",
          "info"
        );
        chrome.runtime.sendMessage({
          action: "SEND_TO_ZR",
          url: href,
          isTorrent: true,
          autoStart: false,
        });
        return;
      }
    },
    true
  );

  // Find actively visible / playing video on screen (Instagram Reels, Shorts, etc.)
  function findActiveVideoOnScreen() {
    const vids = Array.from(document.querySelectorAll("video"));
    if (vids.length === 0) return null;

    // First: actively playing
    const playing = vids.find((v) => !v.paused && v.currentTime > 0 && v.readyState >= 2);
    if (playing) return playing;

    // Second: closest to viewport center
    const vpCenterY = window.innerHeight / 2;
    let closestVid = null;
    let minDistance = Infinity;

    for (const v of vids) {
      const rect = v.getBoundingClientRect();
      if (rect.width < 80 || rect.height < 60) continue;
      if (rect.bottom <= 0 || rect.top >= window.innerHeight) continue;
      const vidCenterY = rect.top + rect.height / 2;
      const dist = Math.abs(vidCenterY - vpCenterY);
      if (dist < minDistance) {
        minDistance = dist;
        closestVid = v;
      }
    }
    return closestVid || vids[0];
  }

  function cleanSocialUrl(raw) {
    if (!raw || !isValidDownloadUrl(raw)) return "";
    try {
      const u = new URL(raw);
      const h = u.hostname.toLowerCase();
      if (globalThis.ZRMediaTargetUtils) {
        if (h.includes("facebook.com") || h.includes("fb.watch")) {
          const canonFb = globalThis.ZRMediaTargetUtils.canonicalFacebookVideoUrl(raw);
          if (canonFb) return canonFb;
        }
        if (h.includes("instagram.com")) {
          const canonIg = globalThis.ZRMediaTargetUtils.canonicalInstagramVideoUrl(raw);
          if (canonIg) return canonIg;
        }
      }
      ["__tn__", "rdid", "notif_id", "notif_t", "ref", "mibextid", "igsh", "is_from_webapp", "sender_device", "_fb_noscript"].forEach((k) =>
        u.searchParams.delete(k)
      );
      for (const k of Array.from(u.searchParams.keys())) {
        if (k.startsWith("__cft__")) u.searchParams.delete(k);
      }
      return u.toString();
    } catch {
      return raw;
    }
  }

  function isResolvedVideoUrl(rawUrl, host) {
    if (!rawUrl) return false;
    try {
      const u = new URL(rawUrl);
      const path = u.pathname;
      const h = (host || u.hostname || "").toLowerCase();
      if (h.includes("facebook.com") || h.includes("fb.watch")) {
        if (globalThis.ZRMediaTargetUtils && globalThis.ZRMediaTargetUtils.canonicalFacebookVideoUrl(rawUrl)) {
          return true;
        }
        if (h.includes("fb.watch")) return path.replace(/\//g, "").length >= 3;
        return (
          /\/(reel|reels|videos)\/[^/?#]+/i.test(path) ||
          (/\/watch\/?/i.test(path) && Boolean(u.searchParams.get("v"))) ||
          /\/share\/[vr]\/[^/?#]+/i.test(path) ||
          Boolean(u.searchParams.get("story_fbid")) ||
          /\/posts\/[^/?#]+/i.test(path)
        );
      }
      if (h.includes("instagram.com")) {
        if (globalThis.ZRMediaTargetUtils && globalThis.ZRMediaTargetUtils.canonicalInstagramVideoUrl(rawUrl)) {
          return true;
        }
        return /\/(reel|reels|p|tv|stories)\/[^/?#]+/i.test(path);
      }
      if (h.includes("tiktok.com")) {
        return /\/video\/\d+/i.test(path) || h.startsWith("vm.") || h.startsWith("vt.");
      }
      if (h.includes("twitter.com") || h.includes("x.com")) {
        return /\/status\/\d+/i.test(path);
      }
      if (h.includes("reddit.com")) {
        return /\/comments\/[^/?#]+/i.test(path);
      }
      return path.length > 1 || u.search.length > 1;
    } catch {
      return false;
    }
  }

  function isGenericPlatformTitle(raw) {
    const t = String(raw || "").replace(/\.mp4$/i, "").trim();
    return (
      !t ||
      /^(facebook|facebook watch|facebook video|watch|reels|instagram|instagram video|tiktok|tiktok video|x|x video|twitter|reddit|reddit video|video|untitled media|home|video by .+|.+ - instagram video)$/i.test(
        t
      )
    );
  }

  function cleanSocialTitle(raw, fallbackName = "Video") {
    if (!raw) return fallbackName;
    let t = String(raw)
      .replace(/^\(\d+\)\s*/i, "")
      .replace(/^\d+(?:[.,]\d+)?[KMB]?\s+views\s*·\s*\d+(?:[.,]\d+)?[KMB]?\s+reactions?\s*\|\s*/i, "")
      .replace(/ - Kick$/i, "")
      .replace(/ \| Instagram$/i, "")
      .replace(/ • Instagram photos and videos$/i, "")
      .replace(/ \/ X$/i, "")
      .replace(/ on X$/i, "")
      .replace(/ \| Facebook$/i, "")
      .replace(/ \| TikTok$/i, "")
      .replace(/ : r\/.+$/i, "")
      .replace(/ - Reddit$/i, "")
      .replace(/\s+/g, " ")
      .trim();
    if (isGenericPlatformTitle(t)) {
      return fallbackName;
    }
    if (t.length > 90) t = Array.from(t).slice(0, 90).join("").replace(/[. ]+$/, "").trim();
    return t;
  }

  function parseHeightFromStream(st) {
    if (!st) return 0;
    let h = Number(st.height) || 0;
    if (st.resolution && /\d+\s*x\s*\d+/i.test(String(st.resolution))) {
      const m = String(st.resolution).match(/(\d+)\s*x\s*(\d+)/i);
      if (m) {
        const w = parseInt(m[1], 10);
        const rh = parseInt(m[2], 10);
        if (w > 0 && rh > 0) {
          // For vertical/portrait videos (e.g. 720x1280 Reels), standard quality label is the smaller edge (720p)
          if (w < rh && (!h || h === rh)) h = w;
          else if (!h) h = rh;
        }
      }
    }
    if (!h) {
      const noteMatch = String(st.formatNote || st.label || "").match(/(\d{3,4})p/i);
      if (noteMatch) h = parseInt(noteMatch[1], 10);
    }
    return h;
  }

  function extractVideoIdFromStreamUrl(rawUrl) {
    if (!rawUrl) return "";
    try {
      const u = new URL(rawUrl);
      return u.searchParams.get("id") || "";
    } catch {
      return "";
    }
  }

  function filterMatchedSniffedStreams(sniffedStreams, { directSrc, durationSec, hostname, videoId, allVideosCount }) {
    const host = (hostname || "").toLowerCase();
    const isFb = host.includes("facebook.com") || host.includes("fb.watch");
    const isIg = host.includes("instagram.com");
    const isReddit = host.includes("reddit.com");
    const isX = host.includes("twitter.com") || host.includes("x.com");
    const directBase = directSrc ? directSrc.split("?")[0] : "";
    const targetVidId = videoId ? String(videoId) : "";

    const hostRelevant = (sniffedStreams || []).filter((st) => {
      if (!st || !st.url) return false;
      const sUrl = stripRangeParams(st.url);
      if (st.contentLength > 0 && st.contentLength < 50000 && !/\.m3u8(\?|$)/i.test(sUrl) && !st.isAudio) return false;
      if (isReddit && !sUrl.includes("redd.it")) return false;
      if (isX && !sUrl.includes("twimg.com")) return false;
      if (isFb && !sUrl.includes("fbcdn.net") && !sUrl.includes("facebook.com") && (!directBase || sUrl.split("?")[0] !== directBase)) {
        return false;
      }
      if (isIg && !sUrl.includes("cdninstagram.com") && !sUrl.includes("fbcdn.net") && (!directBase || sUrl.split("?")[0] !== directBase)) {
        return false;
      }
      return true;
    });

    const hasExactIdMatch =
      Boolean(targetVidId) &&
      hostRelevant.some((st) => {
        const stVid = String(st.videoId || extractVideoIdFromStreamUrl(stripRangeParams(st.url)) || "");
        return Boolean(stVid && stVid === targetVidId);
      });

    const matchesThisVideo = (st) => {
      const sUrl = stripRangeParams(st.url);
      if (directBase && sUrl.split("?")[0] === directBase) return true;
      const stVid = String(st.videoId || extractVideoIdFromStreamUrl(sUrl) || "");
      if (targetVidId && stVid) {
        if (targetVidId === stVid) return true;
        if (hasExactIdMatch) return false;
      }
      if (durationSec > 0 && st.duration > 0) {
        return Math.abs(st.duration - durationSec) <= 2.5;
      }
      // On single-video pages allow host-relevant streams; on multi-video feeds only accept uncertain tracks when no duration/id conflict
      return (allVideosCount || 1) <= 1 || (!targetVidId && !(durationSec > 0 && st.duration > 0));
    };

    const videoStreams = hostRelevant.filter((st) => !st.isAudio && matchesThisVideo(st));
    const audioStreams = hostRelevant.filter((st) => Boolean(st.isAudio) && matchesThisVideo(st));

    // Only pair an audio track onto DASH video tracks when it is positively matched to this video (or there is only 1 video on page)
    const confidentAudio = audioStreams.find((st) => {
      const stVid = String(st.videoId || extractVideoIdFromStreamUrl(st.url) || "");
      if (targetVidId && stVid && targetVidId === stVid) return true;
      if (durationSec > 0 && st.duration > 0 && Math.abs(st.duration - durationSec) <= 2.5) return true;
      return (allVideosCount || 1) <= 1;
    });

    return { videoStreams, audioStreams, pairedAudioUrl: confidentAudio ? stripRangeParams(confidentAudio.url) : "" };
  }

  // Find Instagram Reel / Post link
  function findInstagramPostUrl(vid, element) {
    if (
      window.location.href.includes("/reel/") ||
      window.location.href.includes("/p/") ||
      window.location.href.includes("/reels/")
    ) {
      return cleanSocialUrl(window.location.href) || window.location.href;
    }
    const container = vid
      ? vid.closest(
          "article, div[role='dialog'], div[data-pressable-container='true'], main, section"
        )
      : element?.closest("article, div[role='dialog']");

    if (container) {
      const link = container.querySelector(
        "a[href*='/reel/'], a[href*='/reels/'], a[href*='/p/']"
      );
      if (link && link.href) return cleanSocialUrl(link.href) || link.href;
      const timeLink = container.querySelector("time")?.closest("a");
      if (timeLink && timeLink.href) return cleanSocialUrl(timeLink.href) || timeLink.href;
    }

    let parent = vid ? vid.parentElement : element?.parentElement;
    let depth = 0;
    while (parent && depth < 16) {
      const link = parent.querySelector("a[href*='/reel/'], a[href*='/reels/'], a[href*='/p/']");
      if (link && link.href) return cleanSocialUrl(link.href) || link.href;
      const timeLink = parent.querySelector("time")?.closest("a");
      if (timeLink && timeLink.href) return cleanSocialUrl(timeLink.href) || timeLink.href;
      parent = parent.parentElement;
      depth++;
    }

    return cleanSocialUrl(window.location.href) || window.location.href;
  }

  // Cross-Shadow-DOM ancestor lookup (critical for Reddit shreddit-player web components)
  function closestAcrossShadow(el, selector) {
    let cur = el;
    let guard = 0;
    while (cur && guard < 25) {
      guard++;
      if (cur.closest) {
        const hit = cur.closest(selector);
        if (hit) return hit;
      }
      const root = cur.getRootNode ? cur.getRootNode() : null;
      if (root && root.host) {
        cur = root.host;
      } else {
        break;
      }
    }
    return null;
  }

  // Collect <video> elements across both light DOM and open Shadow DOM (e.g., Reddit shreddit-player)
  function collectAllVideos() {
    const result = [];
    const seen = new Set();
    const addVid = (v) => {
      if (v && !seen.has(v)) {
        seen.add(v);
        result.push(v);
      }
    };
    document.querySelectorAll("video").forEach(addVid);
    const shadowHosts = document.querySelectorAll(
      "shreddit-player, shreddit-player-2, shreddit-embed, shreddit-async-loader, video-js, media-controller"
    );
    for (let i = 0; i < shadowHosts.length; i++) {
      const host = shadowHosts[i];
      if (host && host.shadowRoot) {
        host.shadowRoot.querySelectorAll("video").forEach(addVid);
        const nested = host.shadowRoot.querySelectorAll("shreddit-player, shreddit-player-2");
        for (let j = 0; j < nested.length; j++) {
          if (nested[j].shadowRoot) {
            nested[j].shadowRoot.querySelectorAll("video").forEach(addVid);
          }
        }
      }
    }
    return result;
  }

  function resolveSocialPostTarget(element, hostname) {
    // Twitter / X
    if (hostname.includes("twitter.com") || hostname.includes("x.com")) {
      const tweet = closestAcrossShadow(
        element,
        "article[data-testid='tweet'], [data-testid='tweetDetail'], article"
      );
      let postUrl = "";
      let tweetTitle = "";
      let posterUrl = "";
      let vid =
        element?.tagName === "VIDEO"
          ? element
          : element?.querySelector?.("video") || currentTargetVideo;

      if (tweet) {
        const timeAnchor = tweet.querySelector("a[href*='/status/'] time")?.closest("a");
        const statusAnchor = timeAnchor || tweet.querySelector("a[href*='/status/']");
        if (statusAnchor && statusAnchor.href) {
          const m = statusAnchor.href.match(/(https?:\/\/(?:www\.)?(?:twitter\.com|x\.com)\/[^\/?#]+\/status\/\d+)/i);
          postUrl = m ? m[1] : statusAnchor.href.split("?")[0];
        }
        const textEl = tweet.querySelector("[data-testid='tweetText']");
        const userEl = tweet.querySelector("[data-testid='User-Name']");
        const handleMatch = userEl?.innerText?.match(/@([A-Za-z0-9_]+)/);
        const rawText = textEl?.innerText?.replace(/\s+/g, " ").trim() || "";
        if (handleMatch && rawText) {
          tweetTitle = `${handleMatch[0]} - ${rawText.slice(0, 60)}`;
        } else if (rawText) {
          tweetTitle = rawText.slice(0, 70);
        } else if (handleMatch) {
          tweetTitle = `${handleMatch[0]} X Video`;
        }
        if (!vid) {
          vid = tweet.querySelector("video");
        }
        const thumbImg = tweet.querySelector(
          "img[src*='pbs.twimg.com/amplify_video_thumb'], img[src*='pbs.twimg.com/ext_tw_video_thumb'], img[src*='pbs.twimg.com/media']"
        );
        posterUrl = (vid && vid.poster) || thumbImg?.src || "";
      }

      if (!postUrl) {
        const m = window.location.href.match(/(https?:\/\/(?:www\.)?(?:twitter\.com|x\.com)\/[^\/?#]+\/status\/\d+)/i);
        postUrl = m ? m[1] : window.location.href;
      }

      return {
        url: postUrl,
        postUrl,
        hasResolvedPostUrl: isResolvedVideoUrl(postUrl, hostname),
        title:
          tweetTitle ||
          document.title.replace(/ \/ X$/, "").replace(/ on X$/, "").trim() ||
          "X Video",
        videoEl: vid,
        thumbnail: posterUrl,
      };
    }

    // Reddit (new Shreddit shadow DOM & classic Reddit)
    if (hostname.includes("reddit.com")) {
      const playerEl = closestAcrossShadow(
        element,
        "shreddit-player, shreddit-player-2, shreddit-embed"
      );
      const postEl = closestAcrossShadow(
        element,
        "shreddit-post, [data-testid='post-container'], .Post, article"
      );

      let vid =
        element?.tagName === "VIDEO"
          ? element
          : playerEl?.shadowRoot?.querySelector("video") ||
            element?.querySelector?.("video") ||
            currentTargetVideo;

      let postUrl = "";
      const rawPermalink =
        playerEl?.getAttribute("permalink") ||
        postEl?.getAttribute("permalink") ||
        postEl?.getAttribute("content-href");
      if (rawPermalink) {
        postUrl = rawPermalink.startsWith("http")
          ? rawPermalink
          : `https://www.reddit.com${rawPermalink.startsWith("/") ? "" : "/"}${rawPermalink}`;
      }
      if (!postUrl && postEl) {
        const commentAnchor = postEl.querySelector("a[href*='/comments/']");
        if (commentAnchor && commentAnchor.href) {
          postUrl = commentAnchor.href.split("?")[0];
        }
      }
      if (!postUrl) {
        const anc = closestAcrossShadow(element, "a[href*='/comments/']");
        if (anc && anc.href) {
          postUrl = anc.href.split("?")[0];
        }
      }
      if (!postUrl || (!postUrl.includes("/comments/") && window.location.href.includes("/comments/"))) {
        postUrl = window.location.href;
      }

      const rawTitle =
        playerEl?.getAttribute("post-title") ||
        postEl?.getAttribute("post-title") ||
        postEl?.querySelector("[slot='title'], h1, h2, h3, a[data-click-id='body']")?.innerText?.trim() ||
        document.title.replace(/ : r\/.+$/, "").replace(/ - Reddit$/, "").trim();

      const posterUrl =
        playerEl?.getAttribute("poster") ||
        (vid && vid.poster) ||
        postEl?.querySelector("img[src*='redd.it']")?.src ||
        "";

      const playerSrc = playerEl?.getAttribute("src") || "";

      const finalRedditUrl = postUrl || window.location.href;
      return {
        url: finalRedditUrl,
        postUrl: finalRedditUrl,
        hasResolvedPostUrl: isResolvedVideoUrl(finalRedditUrl, hostname),
        title: (rawTitle || "Reddit Video").replace(/\s+/g, " ").trim(),
        videoEl: vid,
        thumbnail: posterUrl,
        streamHint: isValidDownloadUrl(playerSrc) ? playerSrc : "",
      };
    }

    const vid =
      (element?.tagName === "VIDEO"
        ? element
        : element?.querySelector?.("video") || closestAcrossShadow(element, "video")) ||
      currentTargetVideo;

    let fallbackPostUrl = "";
    let cardTitle = "";
    let cardVideoId = "";

    if (hostname.includes("facebook.com") || hostname.includes("fb.watch")) {
      const curResolved = isResolvedVideoUrl(window.location.href, hostname);
      if (curResolved) {
        fallbackPostUrl = cleanSocialUrl(window.location.href);
      }

      // Walk up inside the single post/reel card (never cross [role='feed'] or multi-video wrappers)
      let card = null;
      let probe = vid || element;
      let steps = 0;
      while (probe && steps < 18) {
        if (probe === document.body || probe === document.documentElement) break;
        const role = probe.getAttribute ? probe.getAttribute("role") : "";
        if (role === "feed" || role === "main" || probe.tagName === "MAIN") break;
        if (probe.querySelectorAll && probe.querySelectorAll("video").length > 1) break;
        card = probe;
        if (role === "article" || role === "dialog") break;
        probe = probe.parentElement;
        steps++;
      }

      if (card && card.querySelectorAll) {
        if (!fallbackPostUrl) {
          const linkSelectors = [
            "a[href*='/reel/']",
            "a[href*='/reels/']",
            "a[href*='/videos/']",
            "a[href*='/watch/?v=']",
            "a[href*='/watch?v=']",
            "a[href*='&v=']",
            "a[href*='?v=']",
            "a[href*='/share/v/']",
            "a[href*='/share/r/']",
            "a[href*='story_fbid=']",
            "a[href*='/posts/']",
            "a[href*='fb.watch/']",
          ];
          const anchors = card.querySelectorAll(linkSelectors.join(", "));
          for (const a of anchors) {
            if (a.href && isValidDownloadUrl(a.href) && isResolvedVideoUrl(a.href, hostname)) {
              fallbackPostUrl = cleanSocialUrl(a.href);
              break;
            }
          }
        }

        // Extract author + caption text from the post card
        const uiWords = /^(like|comment|share|send|follow|following|subscribe|sponsored|reels|watch|see more|see less|more|mute|unmute|play|pause|\d+\s*[smhdwy]|just now)$/i;
        let author = "";
        let caption = "";

        const msgNodes = card.querySelectorAll(
          "[data-ad-preview='message'], [data-ad-comet-preview='message'], [data-testid='post_message'], blockquote"
        );
        for (const n of msgNodes) {
          const txt = (n.innerText || "").replace(/\s+/g, " ").trim();
          if (txt.length > 2 && !uiWords.test(txt)) {
            caption = txt;
            break;
          }
        }
        if (!caption) {
          const dirNodes = card.querySelectorAll("[dir='auto'], span[dir='auto'], div[dir='auto']");
          for (const n of dirNodes) {
            if (n.closest("button, [role='button'], h1, h2, h3, h4")) continue;
            const txt = (n.innerText || "").replace(/\s+/g, " ").trim();
            if (txt.length >= 6 && !uiWords.test(txt) && !/^\d+(?:[.,]\d+)?[KMB]?(?:\s+(?:views|likes|comments|shares))?$/i.test(txt)) {
              caption = txt;
              break;
            }
          }
        }

        const authorEl = card.querySelector("h2 a, h3 a, h4 a, strong a, h2, h3, h4, a[role='link'] strong");
        if (authorEl && authorEl.innerText) {
          const aTxt = authorEl.innerText.replace(/\s+/g, " ").trim();
          if (aTxt.length > 1 && aTxt.length <= 50 && !uiWords.test(aTxt)) {
            author = aTxt;
          }
        }

        if (caption) {
          const shortCap = caption.length > 75 ? caption.slice(0, 75).trim() + "..." : caption;
          cardTitle = author && !shortCap.toLowerCase().startsWith(author.toLowerCase())
            ? `${author} - ${shortCap}`
            : shortCap;
        } else if (author) {
          cardTitle = `${author} - Facebook Video`;
        }
      }

      const idMatch = (fallbackPostUrl || window.location.href).match(/(?:\/reel\/|\/videos\/|[?&]v=)(\d{6,})/i);
      if (idMatch) cardVideoId = idMatch[1];
    } else if (hostname.includes("tiktok.com")) {
      const card = closestAcrossShadow(
        element,
        "[data-e2e='recommend-list-item-container'], [class*='DivItemContainer'], article"
      );
      if (!window.location.href.includes("/video/") && card) {
        const anchor = card.querySelector("a[href*='/video/']");
        if (anchor && anchor.href && isValidDownloadUrl(anchor.href)) {
          fallbackPostUrl = cleanSocialUrl(anchor.href);
        }
      }
      const descEl = (card || document).querySelector("[data-e2e='browse-video-desc'], [data-e2e='video-desc']");
      const userEl = (card || document).querySelector("[data-e2e='browse-username'], [data-e2e='video-author-uniqueid']");
      const desc = descEl?.innerText?.replace(/\s+/g, " ").trim() || "";
      const user = userEl?.innerText?.replace(/\s+/g, " ").trim() || "";
      if (user && desc) cardTitle = `${user} - ${desc.slice(0, 65)}`;
      else if (desc) cardTitle = desc.slice(0, 75);
      else if (user) cardTitle = `${user} - TikTok Video`;
    }

    const resolvedUrl = fallbackPostUrl || cleanSocialUrl(window.location.href);
    const hasResolvedPostUrl = isResolvedVideoUrl(resolvedUrl, hostname);
    const docCleaned = cleanSocialTitle(document.title, "");
    const fallbackGeneric = hostname.includes("facebook.com") || hostname.includes("fb.watch")
      ? (cardVideoId ? `Facebook Video ${cardVideoId}` : "Facebook Video")
      : hostname.includes("tiktok.com")
      ? "TikTok Video"
      : "Video";

    return {
      url: resolvedUrl,
      postUrl: resolvedUrl,
      hasResolvedPostUrl,
      videoId: cardVideoId,
      title: cleanSocialTitle(cardTitle, "") || docCleaned || fallbackGeneric,
      videoEl: vid,
      thumbnail: vid?.poster || "",
    };
  }

  // Extract clean target URL and best human filename/title
  function extractMediaTarget(element) {
    const hostname = window.location.hostname;
    let title = document.title || "Video";

    // 1. YouTube
    if (hostname.includes("youtube.com") || hostname.includes("youtu.be")) {
      const card = element?.closest?.(
        "ytd-rich-item-renderer, ytd-video-renderer, ytd-compact-video-renderer, ytd-grid-video-renderer"
      );
      if (card) {
        const titleEl = card.querySelector("#video-title, #video-title-link");
        const linkEl = card.querySelector("a#thumbnail, a#video-title-link");
        const cardTitle =
          titleEl?.innerText?.trim() || titleEl?.getAttribute("title") || "";
        const cardUrl = linkEl?.href || window.location.href;
        if (cardTitle && cardUrl) {
          return {
            url: cardUrl,
            title: cardTitle,
            videoEl: card.querySelector("video"),
          };
        }
      }

      const ytTitle = document.querySelector(
        "h1.ytd-watch-metadata yt-formatted-string, #title h1, h1.title"
      );
      if (ytTitle && ytTitle.innerText) {
        title = ytTitle.innerText.trim();
      } else {
        title = document.title.replace(/ - YouTube$/, "").trim();
      }
      return {
        url: window.location.href,
        title,
        videoEl:
          element?.tagName === "VIDEO"
            ? element
            : element?.querySelector?.("video") || document.querySelector("video"),
      };
    }

    // 2. Instagram (Reels, Stories, and Home Feed Articles)
    if (hostname.includes("instagram.com")) {
      const explicitVid =
        element?.tagName === "VIDEO"
          ? element
          : element?.querySelector?.("video") || element?.closest?.("video");
      const activePlaying = Array.from(document.querySelectorAll("video")).find(
        (v) => !v.paused && v.currentTime > 0 && v.readyState >= 2
      );
      const vid =
        explicitVid ||
        activePlaying ||
        currentTargetVideo ||
        document.querySelector("video");

      const postUrl = cleanSocialUrl(findInstagramPostUrl(vid, element)) || window.location.href;
      const hasResolvedPostUrl = isResolvedVideoUrl(postUrl, hostname);

      let author = "";
      let caption = "";

      const postContainer = vid
        ? vid.closest(
            "article, div[role='dialog'], div[data-pressable-container='true'], main, section"
          )
        : element?.closest("article, div[role='dialog']");

      if (postContainer) {
        const authorEl = postContainer.querySelector(
          "header h2, header a, a[role='link']:not([href*='/p/']):not([href*='/reel/'])"
        );
        if (authorEl && authorEl.innerText) {
          author = authorEl.innerText.replace(/[\r\n\t]+/g, " ").trim();
        }

        const captionNodes = postContainer.querySelectorAll(
          "h1, div._a9zs, span._aade, span._aaco, span[dir='auto'], div[dir='auto']"
        );
        for (const node of captionNodes) {
          if (
            node.closest(
              "time, a[href*='/audio/'], a[href*='/music/'], button, header"
            )
          )
            continue;
          const t = node.innerText?.trim();
          if (t && t.length > 3) {
            caption = t
              .replace(/[\r\n\t]+/g, " ")
              .replace(/\s*\.\.\.\s*more$/i, "")
              .trim();
            if (caption.length > 60) caption = caption.slice(0, 60).trim() + "...";
            break;
          }
        }
      }

      let cleanAuthor = author ? author.replace(/[\r\n\t]+/g, " ").trim() : "";
      let cleanCaption = caption ? caption.replace(/[\r\n\t]+/g, " ").trim() : "";
      let postTitle = "";
      if (cleanAuthor && cleanCaption) {
        postTitle = `${cleanAuthor} - ${cleanCaption}`;
      } else if (cleanAuthor) {
        postTitle = `${cleanAuthor} - Instagram Video`;
      } else if (cleanCaption) {
        postTitle = cleanCaption;
      } else {
        postTitle = cleanSocialTitle(document.title, "") || "Instagram Video";
      }
      postTitle = postTitle.replace(/[\\/:*?"<>|]/g, "_").trim();

      // Find poster thumbnail image
      let posterUrl = "";
      if (vid && vid.poster) {
        posterUrl = vid.poster;
      } else if (postContainer) {
        const img = postContainer.querySelector(
          "img[srcset], img[src*='cdninstagram']"
        );
        if (img && img.src) posterUrl = img.src;
      }

      return {
        url: postUrl,
        pageUrl: postUrl,
        hasResolvedPostUrl,
        title: postTitle,
        postUrl,
        videoEl: vid,
        thumbnail: posterUrl,
      };
    }

    // 3. Kick.com (Streams & VODs)
    if (hostname.includes("kick.com")) {
      let kickTitle = "";
      const titleEl = document.querySelector(
        ".stream-title, h1, h2, span[title]"
      );
      if (titleEl && titleEl.innerText) {
        kickTitle = titleEl.innerText.trim();
      }
      if (!kickTitle) {
        kickTitle = document.title
          .replace(/ - Kick$/, "")
          .replace(/ \| Kick$/, "")
          .replace(/ - Watch Live on Kick$/, "")
          .trim();
      }
      const vid =
        (element?.tagName === "VIDEO"
          ? element
          : element?.querySelector?.("video")) || currentTargetVideo;
      return {
        url: window.location.href,
        title: kickTitle || "Kick Video",
        videoEl: vid,
      };
    }

    // 4. Popular Social & Video platforms natively supported by yt-dlp
    if (
      hostname.includes("twitch.tv") ||
      hostname.includes("tiktok.com") ||
      hostname.includes("facebook.com") ||
      hostname.includes("fb.watch") ||
      hostname.includes("twitter.com") ||
      hostname.includes("x.com") ||
      hostname.includes("vimeo.com") ||
      hostname.includes("dailymotion.com") ||
      hostname.includes("reddit.com") ||
      hostname.includes("bilibili.com") ||
      hostname.includes("soundcloud.com") ||
      hostname.includes("bsky.app")
    ) {
      return resolveSocialPostTarget(element, hostname);
    }

    // 5. Direct HTML5 Video Element check
    if (element) {
      let vid = null;
      if (element.tagName === "VIDEO") {
        vid = element;
      } else {
        vid = element.querySelector?.("video") || element.closest?.("video");
      }

      if (vid) {
        if (vid.currentSrc && isValidDownloadUrl(vid.currentSrc)) {
          return { url: vid.currentSrc, title, videoEl: vid };
        }
        if (vid.src && isValidDownloadUrl(vid.src)) {
          return { url: vid.src, title, videoEl: vid };
        }
        const source = vid.querySelector("source");
        if (source && source.src && isValidDownloadUrl(source.src)) {
          return { url: source.src, title, videoEl: vid };
        }
      }
    }

    // 5.5 Direct Image Element check
    if (element) {
      const img = element.tagName === "IMG" ? element : element.querySelector?.("img") || element.closest?.("img");
      if (img) {
        const imgSrc = img.currentSrc || img.src;
        if (isValidDownloadUrl(imgSrc)) {
          const imgTitle = (img.alt || img.title || "").trim() || title;
          return {
            url: imgSrc,
            title: imgTitle,
            videoEl: null,
            isDirectFile: true,
            isImage: true,
          };
        }
      }
    }

    // 6. Anchor links
    const anchor = element?.closest?.("a");
    if (anchor && anchor.href && isValidDownloadUrl(anchor.href)) {
      return {
        url: anchor.href,
        title: anchor.innerText?.trim() || title,
        videoEl: null,
      };
    }

    // 7. Fallback to current Page URL
    return {
      url: window.location.href,
      title,
      videoEl:
        element?.tagName === "VIDEO"
          ? element
          : element?.querySelector?.("video"),
    };
  }

  // ---------------------------------------------------------------------------
  // IDM-Style Format Dropdown Menu
  // ---------------------------------------------------------------------------
  function hideDropdown() {
    dropdownSeq++; // invalidates any async build still in flight
    if (activeDropdown) {
      activeDropdown.remove();
      activeDropdown = null;
    }
    document.querySelectorAll("#zr-format-dropdown").forEach((n) => n.remove());
    try {
      scheduleHide();
    } catch (e) {}
  }

  // Close the quality list on ANY outside interaction (clicks, other tabs/iframes, scroll, Esc)
  (function installDropdownDismissers() {
    const dismissIfOutside = (e) => {
      if (!activeDropdown) return;
      const path = e.composedPath ? e.composedPath() : [e.target];
      if (path.includes(activeDropdown)) return;
      if (activeGrabberButton && path.includes(activeGrabberButton)) return;
      hideDropdown();
    };
    ["pointerdown", "mousedown", "touchstart", "click", "auxclick", "contextmenu"].forEach((t) =>
      window.addEventListener(t, dismissIfOutside, true)
    );
    window.addEventListener(
      "keydown",
      (e) => {
        if (e.key === "Escape" && activeDropdown) hideDropdown();
      },
      true
    );
    // Clicking inside an iframe (video players) never reaches this document, but it blurs the window.
    window.addEventListener("blur", () => {
      if (activeDropdown) hideDropdown();
    });
    window.addEventListener("resize", () => {
      if (activeDropdown) hideDropdown();
    });
    window.addEventListener(
      "scroll",
      (e) => {
        if (activeDropdown && !(e.target && activeDropdown.contains && activeDropdown.contains(e.target))) {
          hideDropdown();
        }
      },
      true
    );
    document.addEventListener("visibilitychange", () => {
      if (document.hidden && activeDropdown) hideDropdown();
    });
  })();

  // --- Real quality list (IDM-style) from ZR Downloader's yt-dlp engine -------------------------
  let dropdownSeq = 0;
  const zrFormatsCache = new Map(); // pageUrl -> { t, promise }
  const ZR_FORMAT_HOSTS =
    /(youtube\.com|youtu\.be|instagram\.com|facebook\.com|fb\.watch|tiktok\.com|twitter\.com|x\.com|vimeo\.com|dailymotion\.com|reddit\.com|twitch\.tv|kick\.com)/i;

  function canonicalizePageUrl(rawUrl) {
    try {
      const u = new URL(rawUrl);
      const host = u.hostname.toLowerCase();
      if (host.includes("youtube.com") && u.pathname === "/watch" && u.searchParams.get("v")) {
        return `https://www.youtube.com/watch?v=${u.searchParams.get("v")}`;
      }
      if (host === "youtu.be") {
        const vid = u.pathname.replace(/^\/+/, "").split("/")[0];
        if (vid) return `https://www.youtube.com/watch?v=${vid}`;
      }
      if (host.includes("twitter.com") || host.includes("x.com")) {
        const m = u.pathname.match(/^\/([^\/]+)\/status\/(\d+)/i);
        if (m) return `https://x.com/${m[1]}/status/${m[2]}`;
      }
      if (host.includes("reddit.com")) {
        const m = u.pathname.match(/^(\/(?:r|u|user)\/[^\/]+\/comments\/[^\/]+(?:\/[^\/]+)?)/i);
        if (m) return `https://www.reddit.com${m[1]}/`;
      }
    } catch {}
    return rawUrl;
  }

  function isStreamPremium(st) {
    if (!st) return false;
    return Boolean(st.isPremium) || /premium/i.test(st.formatNote || st.label || "") || String(st.id) === "616" || String(st.id) === "356";
  }

  function fetchRealFormats(pageUrl) {
    const cacheKey = canonicalizePageUrl(pageUrl);
    const hit = zrFormatsCache.get(cacheKey);
    if (hit && Date.now() - hit.t < 10 * 60 * 1000) return hit.promise;
    const promise = new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage({ action: "GET_FORMATS", url: cacheKey }, (resp) => {
          if (chrome.runtime.lastError || !resp || !resp.ok || !resp.info) {
            zrFormatsCache.delete(cacheKey);
            resolve(null);
            return;
          }
          resolve(resp.info);
        });
      } catch (e) {
        zrFormatsCache.delete(cacheKey);
        resolve(null);
      }
    });
    zrFormatsCache.set(cacheKey, { t: Date.now(), promise });
    return promise;
  }

  function prefetchFormatsForPage(targetUrl) {
    try {
      const urlToFetch = targetUrl || location.href;
      if (ZR_FORMAT_HOSTS.test(location.hostname)) {
        if (location.hostname.includes("youtube.com") || location.hostname.includes("youtu.be")) {
          if (location.hostname.includes("youtube.com") && !location.pathname.startsWith("/watch") && !location.pathname.startsWith("/shorts")) {
            return;
          }
          fetchRealFormats(urlToFetch);
          return;
        }
        if (/(facebook|instagram)\.com$/i.test(location.hostname) && location.pathname === "/" && !targetUrl) {
          return;
        }
        let u = urlToFetch;
        if (globalThis.ZRMediaTargetUtils) {
          if (/facebook\.com|fb\.watch/i.test(location.hostname)) {
            u = globalThis.ZRMediaTargetUtils.resolveVideoPageUrl("facebook", urlToFetch, [location.href]);
          } else if (/instagram\.com/i.test(location.hostname)) {
            u = globalThis.ZRMediaTargetUtils.resolveVideoPageUrl("instagram", urlToFetch, [location.href]);
          }
        }
        // Only prefetch non-YouTube pages when the URL actually points to a specific post/video
        if (!u || !isResolvedVideoUrl(u, location.hostname)) {
          return;
        }
        fetchRealFormats(u);
      }
    } catch (e) {}
  }

  function buildRealFormatOptions(info, pageUrl, fallbackTitle, durStr) {
    const rawStreams = (info.videoStreams || []).filter((s) => s && s.vcodec !== "none");
    if (!rawStreams.length) return [];

    const cleanedInfoTitle = cleanSocialTitle(info.title, "");
    const cleanedFallback = cleanSocialTitle(String(fallbackTitle || "").replace(/\.mp4$/i, ""), "");
    const chosenTitle =
      cleanedInfoTitle && !isGenericPlatformTitle(cleanedInfoTitle)
        ? cleanedInfoTitle
        : cleanedFallback && !isGenericPlatformTitle(cleanedFallback)
        ? cleanedFallback
        : cleanedInfoTitle || cleanedFallback || "Video";

    const cleanTitle = chosenTitle.length > 65 ? chosenTitle.slice(0, 65).trim() + "..." : chosenTitle;
    const shortTitle = getShortTitle(cleanTitle, 28);
    const dur = durStr || formatDurationForList(info.duration);

    // One row per (resolvedHeight/label, fps, isPremium): prefer MP4, then largest stream
    const best = new Map();
    const score = (x) => (x.ext === "mp4" ? 1e13 : 0) + (x.filesize || 0);
    rawStreams.forEach((st) => {
      const rh = parseHeightFromStream(st);
      const fps = st.fps && st.fps > 30 ? st.fps : 30;
      const premSuffix = isStreamPremium(st) ? "_prem" : "";
      const noteTag = rh ? String(rh) : String(st.formatNote || st.label || st.id || "video");
      const key = `${noteTag}_${fps}${premSuffix}`;
      const cur = best.get(key);
      if (!cur || score(st) > score(cur)) best.set(key, { ...st, _resolvedHeight: rh });
    });
    const rows = Array.from(best.values()).sort(
      (a, b) =>
        (b._resolvedHeight || 0) - (a._resolvedHeight || 0) ||
        (isStreamPremium(b) ? 1 : 0) - (isStreamPremium(a) ? 1 : 0) ||
        (b.fps || 0) - (a.fps || 0)
    );

    const options = [];
    rows.forEach((st) => {
      const h = st._resolvedHeight || 0;
      const prem = isStreamPremium(st);
      const noteRaw = String(st.formatNote || st.label || "").trim();
      const hd = h
        ? prem
          ? `${h}p Premium HD`
          : h >= 720
          ? `${h}p HD`
          : `${h}p`
        : noteRaw || "HD";
      const fpsInfo = st.fps && st.fps > 30 ? ` ${st.fps}fps` : "";
      const sizeInfo = st.filesize ? `, ${formatBytes(st.filesize)}` : "";
      options.push({
        label: `${shortTitle}, MP4 file, ${dur}quality ${hd}${fpsInfo}${sizeInfo}`,
        fullLabel: `${cleanTitle}, MP4 file, ${dur}quality ${hd}${fpsInfo}${sizeInfo}`,
        shortTitle,
        formatDisplay: `${hd}${fpsInfo} • ${(st.ext || "mp4").toUpperCase()}${st.filesize ? " • " + formatBytes(st.filesize) : ""}`,
        quality: h ? (prem ? `${h}p Premium` : `${h}p`) : hd,
        isPremium: prem,
        formatId: st.id,
        url: pageUrl,
        container: "MP4",
        filename: `${cleanTitle}.mp4`,
      });
    });

    options.push({
      label: `${shortTitle}, MP3 Audio, ${dur}Highest Quality`,
      fullLabel: `${cleanTitle}, MP3 Audio, ${dur}Highest Quality`,
      shortTitle,
      formatDisplay: "MP3 Audio",
      quality: "Audio",
      url: pageUrl,
      container: "MP3",
      filename: `${cleanTitle}.mp3`,
    });

    if (info.thumbnail && /^https?:/i.test(info.thumbnail)) {
      options.push({
        label: `${shortTitle}, Thumbnail (JPG)`,
        fullLabel: `${cleanTitle}, Thumbnail (JPG)`,
        shortTitle,
        formatDisplay: "Thumbnail JPG",
        quality: "Thumbnail",
        url: info.thumbnail,
        container: "JPG",
        isDirectFile: true,
        filename: `${cleanTitle.slice(0, 45)}_thumbnail.jpg`,
      });
    }
    return options;
  }

  function formatDurationForList(totalSec) {
    if (!totalSec || isNaN(totalSec) || totalSec <= 0) return "";
    const s = Math.round(totalSec);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    if (h > 0) return m > 0 ? `${h} hours ${m} min, ` : `${h} hours, `;
    if (m > 0 && s % 60 === 0) return `${m} min, `;
    return `${s} sec, `;
  }

  function createDropdownShell(anchorBtn) {
    document.querySelectorAll("#zr-format-dropdown").forEach((n) => n.remove());
    const shell = document.createElement("div");
    shell.id = "zr-format-dropdown";
    Object.assign(shell.style, {
      position: "fixed",
      zIndex: "2147483647",
      background: "#ffffff",
      border: "1px solid #717171",
      boxShadow: "0 4px 16px rgba(0,0,0,0.35)",
      borderRadius: "2px",
      minWidth: "380px",
      maxWidth: "640px",
      fontFamily: 'Tahoma, "Segoe UI", Arial, sans-serif',
      fontSize: "12px",
      color: "#0f172a",
      direction: "ltr",
      userSelect: "none",
      overflow: "hidden",
    });
    const loading = document.createElement("div");
    loading.innerText = "ZR Downloader — fetching available qualities…";
    Object.assign(loading.style, { padding: "10px 14px", color: "#475569" });
    shell.appendChild(loading);
    const btnRect = anchorBtn.getBoundingClientRect();
    shell.style.top = `${Math.min(window.innerHeight - 120, btnRect.bottom + 2)}px`;
    if (btnRect.left < window.innerWidth / 2) {
      shell.style.left = `${Math.max(8, btnRect.left)}px`;
    } else {
      shell.style.right = `${Math.max(8, window.innerWidth - btnRect.right)}px`;
    }
    (document.fullscreenElement || document.webkitFullscreenElement || document.body).appendChild(shell);
    activeDropdown = shell;
    return shell;
  }

  async function showFormatDropdown(anchorBtn, mediaTarget) {
    if (activeDropdown) {
      hideDropdown();
      return;
    }
    // Show the panel immediately (IDM-like) and fill it when the data arrives.
    const shell = createDropdownShell(anchorBtn);
    const mySeq = ++dropdownSeq;
    const stillOpen = () => activeDropdown === shell && dropdownSeq === mySeq && shell.isConnected;

    // Preserve specific mediaTarget attached to this button (crossing Shadow DOM if needed)
    if (!mediaTarget || (!mediaTarget.videoEl && !mediaTarget.postUrl)) {
      const allVids = collectAllVideos();
      let targetActiveVid = allVids.find((v) => !v.paused && v.currentTime > 0 && v.readyState >= 2);
      if (!targetActiveVid) {
        targetActiveVid = allVids.find((v) => {
          const r = v.getBoundingClientRect();
          return r.width > 120 && r.height > 120 && r.top < window.innerHeight && r.bottom > 0;
        });
      }
      if (!targetActiveVid && currentTargetVideo) {
        targetActiveVid = currentTargetVideo;
      }
      if (targetActiveVid) {
        currentTargetVideo = targetActiveVid;
        mediaTarget = extractMediaTarget(targetActiveVid);
      } else if (currentTargetContainer) {
        mediaTarget = extractMediaTarget(currentTargetContainer);
      }
    } else if (mediaTarget.videoEl) {
      currentTargetVideo = mediaTarget.videoEl;
    }

    mediaTarget = mediaTarget || {};

    let sniffedStreams = [];
    try {
      const resp = await chrome.runtime.sendMessage({
        action: "GET_SNIFFED_MEDIA",
      });
      if (resp && Array.isArray(resp.streams)) {
        sniffedStreams = resp.streams;
      }
    } catch (e) {}

    if (!stillOpen()) return;

    const title = mediaTarget.title || document.title.replace(/ - YouTube$/, "").trim() || "Video";
    const hostname = window.location.hostname;
    const vid = mediaTarget.videoEl || currentTargetVideo;
    const directSrc =
      vid && vid.currentSrc && isValidDownloadUrl(vid.currentSrc)
        ? stripRangeParams(vid.currentSrc)
        : vid && vid.src && isValidDownloadUrl(vid.src)
        ? stripRangeParams(vid.src)
        : "";

    let directPath = "";
    if (directSrc) {
      try {
        directPath = new URL(directSrc).pathname;
      } catch (e) {}
    }

    function formatDurationHuman(totalSec) {
      if (!totalSec || isNaN(totalSec) || totalSec <= 0) return "";
      const s = Math.round(totalSec);
      const hours = Math.floor(s / 3600);
      const mins = Math.floor((s % 3600) / 60);
      const secs = s % 60;
      if (hours > 0) {
        return mins > 0 ? `${hours} hours ${mins} min, ` : `${hours} hours, `;
      }
      if (mins > 0 && secs === 0) {
        return `${mins} min, `;
      }
      return `${s} sec, `;
    }

    let durationSec = 0;
    if (vid && vid.duration && !isNaN(vid.duration) && isFinite(vid.duration)) {
      durationSec = Math.round(vid.duration);
    }
    const durStr = formatDurationHuman(durationSec);

    const options = [];

    // 0. Build base options immediately so the menu opens with zero lag
    const pageUrl = (function () {
      let p = mediaTarget.postUrl || mediaTarget.url || window.location.href;
      if (/^(blob:|data:)/i.test(p)) p = window.location.href;
      if (hostname.includes("youtube.com") && !/[?&]v=/.test(p) && !p.includes("youtu.be/")) {
        p = window.location.href;
      }
      return p;
    })();
    let resolvedPageUrl = pageUrl;
    let resolvedTitle = title;
    const isYouTubeHost = hostname.includes("youtube.com") || hostname.includes("youtu.be");
    const isKickHost = hostname.includes("kick.com");
    let hasResolvedPost = false;
    let canQueryYtdlp = false;

    try {
    // 1. YouTube - Query REAL available qualities from player API, subtitles, and thumbnail
    if (hostname.includes("youtube.com") || hostname.includes("youtu.be")) {
      let ytData = await getYouTubeDataWithTimeout(80);
      if (!ytData || !ytData.qualities || ytData.qualities.length === 0) {
        ytData = parseYouTubeFromDom() || ytData;
      }

      const allStandard = [
        "2160p (4K)",
        "1440p (2K)",
        "1080p HD",
        "720p HD",
        "480p",
        "360p",
        "240p",
        "144p",
      ];
      let availableQualities = [];
      if (ytData && ytData.qualities && ytData.qualities.length > 0) {
        // Show ONLY real available qualities detected from player API
        availableQualities = sortQualities(ytData.qualities);
      } else {
        availableQualities = allStandard;
      }

      // Add ONLY qualities that actually exist for this video with real metadata
      const shortTitle = getShortTitle(title, 28);
      availableQualities.forEach((q) => {
        const qTag = q.toLowerCase().includes("hd") || parseInt(q, 10) < 720 ? q : `${q} HD`;
        const meta = ytData?.streamMeta?.[q] || ytData?.streamMeta?.[qTag];
        const sizeInfo = meta?.contentLength ? ` (${formatBytes(meta.contentLength)})` : "";
        const fpsInfo = meta?.fps && meta.fps > 30 ? ` ${meta.fps}fps` : "";
        options.push({
          label: `${shortTitle}, MP4 file, quality ${qTag}${fpsInfo}${sizeInfo}`,
          fullLabel: `${title}, MP4 file, ${durStr}quality ${qTag}${fpsInfo}${sizeInfo}`,
          shortTitle: shortTitle,
          formatDisplay: `${qTag}${fpsInfo} • MP4${sizeInfo}`,
          quality: qTag,
          url: mediaTarget.url || window.location.href,
          container: "MP4",
        });
      });

      // MP3 Audio
      options.push({
        label: `${shortTitle}, MP3 Audio, Highest Quality`,
        fullLabel: `${title}, MP3 Audio, ${durStr}Highest Quality`,
        shortTitle: shortTitle,
        formatDisplay: "MP3 Audio (320k)",
        quality: "Audio",
        url: mediaTarget.url || window.location.href,
        container: "MP3",
      });

      // Thumbnail Image
      const thumbUrl =
        ytData?.thumbnail ||
        (ytData?.videoId
          ? `https://i.ytimg.com/vi/${ytData.videoId}/maxresdefault.jpg`
          : "");
      if (thumbUrl) {
        options.push({
          label: `${shortTitle}, Thumbnail (High Quality JPG Image)`,
          fullLabel: `${title}, Thumbnail (High Quality JPG Image)`,
          shortTitle: shortTitle,
          formatDisplay: "Thumbnail JPG",
          quality: "Thumbnail",
          url: thumbUrl,
          container: "JPG",
          isDirectFile: true,
          filename: `${title.slice(0, 50)}_thumbnail.jpg`,
        });
      }

      // Subtitles / Captions if available
      if (ytData && Array.isArray(ytData.subtitles) && ytData.subtitles.length > 0) {
        ytData.subtitles.forEach((sub) => {
          options.push({
            label: `${shortTitle}, Subtitle - ${sub.name} [${sub.languageCode.toUpperCase()}] (.vtt)`,
            fullLabel: `${title}, Subtitle - ${sub.name} [${sub.languageCode.toUpperCase()}] (.vtt)`,
            shortTitle: shortTitle,
            formatDisplay: `Sub [${sub.languageCode.toUpperCase()}]`,
            quality: "Subtitle",
            url: sub.baseUrl.includes("fmt=")
              ? sub.baseUrl
              : `${sub.baseUrl}&fmt=vtt`,
            container: "VTT",
            isDirectFile: true,
            filename: `${title.slice(0, 50)}_${sub.languageCode}.vtt`,
          });
        });
      }
    } else if (hostname.includes("kick.com")) {
      // 3. Kick.com (VODs & Live Streams)
      const cleanTitle = title.length > 55 ? title.slice(0, 55) + "..." : title;
      const kickUrl = window.location.href;

      const kickRenditions = [
        { res: "1080p HD", kbps: "8089 kbps", quality: "1080p HD" },
        { res: "720p HD", kbps: "3402 kbps", quality: "720p HD" },
        { res: "480p", kbps: "1454 kbps", quality: "480p" },
        { res: "360p", kbps: "615 kbps", quality: "360p" },
        { res: "160p", kbps: "224 kbps", quality: "160p" },
      ];

      kickRenditions.forEach((rend) => {
        options.push({
          label: `${cleanTitle}, MP4 file, ${durStr}quality ${rend.res}, ${rend.kbps}`,
          quality: rend.quality,
          formatDisplay: `${rend.res} • MP4`,
          container: "MP4",
          url: kickUrl,
        });
        options.push({
          label: `${cleanTitle}, TS file, ${durStr}quality ${rend.res}, ${rend.kbps}`,
          quality: rend.quality,
          formatDisplay: `${rend.res} • TS`,
          container: "TS",
          url: kickUrl,
        });
      });
    } else {
      // 4. Instagram, Facebook, TikTok, Twitter/X, Reddit, Vimeo & General HTML5 Video
      // Never inject hardcoded fake resolutions — show ONLY real formats for THIS video
      const needsSocialData = /(facebook\.com|fb\.watch|instagram\.com)/i.test(hostname);
      const socialData = needsSocialData ? await getSocialDataWithTimeout(vid, 80) : null;
      if (!stillOpen()) return;

      const resolvedVideoId = String(socialData?.videoId || mediaTarget.videoId || "");
      const requiresResolvedPost = /(facebook\.com|fb\.watch|instagram\.com|tiktok\.com|twitter\.com|x\.com|reddit\.com)/i.test(hostname);
      const isKnownMediaSite = ZR_FORMAT_HOSTS.test(hostname);

      const candidateSocialPostUrl = socialData?.postUrl ? cleanSocialUrl(socialData.postUrl) : "";
      const cleanedPageUrl = cleanSocialUrl(pageUrl) || pageUrl;
      resolvedPageUrl =
        candidateSocialPostUrl && isResolvedVideoUrl(candidateSocialPostUrl, hostname)
          ? candidateSocialPostUrl
          : cleanedPageUrl;

      if (!isKnownMediaSite && directSrc) {
        resolvedPageUrl = directSrc;
      }

      hasResolvedPost = requiresResolvedPost
        ? isResolvedVideoUrl(resolvedPageUrl, hostname)
        : Boolean(resolvedPageUrl && !/^(blob:|data:)/i.test(resolvedPageUrl));
      canQueryYtdlp = isKnownMediaSite && (!requiresResolvedPost || hasResolvedPost);

      const cleanedCurrent = cleanSocialTitle(String(title || "").replace(/\.mp4$/i, ""), "");
      const cleanedSocial = cleanSocialTitle(socialData?.title || "", "");
      const genericFallback = hostname.includes("facebook.com") || hostname.includes("fb.watch")
        ? (resolvedVideoId ? `Facebook Video ${resolvedVideoId}` : "Facebook Video")
        : hostname.includes("instagram.com")
        ? (resolvedVideoId ? `Instagram Video ${resolvedVideoId}` : "Instagram Video")
        : hostname.includes("tiktok.com")
        ? "TikTok Video"
        : hostname.includes("twitter.com") || hostname.includes("x.com")
        ? "X Video"
        : hostname.includes("reddit.com")
        ? "Reddit Video"
        : "Video";

      resolvedTitle =
        cleanedCurrent && !isGenericPlatformTitle(cleanedCurrent)
          ? cleanedCurrent
          : cleanedSocial && !isGenericPlatformTitle(cleanedSocial)
          ? cleanedSocial
          : cleanedCurrent || cleanedSocial || genericFallback;

      const cleanTitle = resolvedTitle.length > 65 ? resolvedTitle.slice(0, 65).trim() + "..." : resolvedTitle;
      const shortTitle = getShortTitle(cleanTitle, 28);
      mediaTarget.title = cleanTitle;
      mediaTarget.postUrl = resolvedPageUrl;

      const matched = filterMatchedSniffedStreams(sniffedStreams, {
        directSrc,
        durationSec,
        hostname,
        videoId: resolvedVideoId,
        allVideosCount: collectAllVideos().length,
      });

      const seenUrls = new Set();
      const seenKeys = new Set();

      // A. Direct playable versions extracted from Facebook/Instagram React fiber props
      const socialVersions = [
        ...(Array.isArray(socialData?.versions) ? socialData.versions : []),
        ...(socialData?.hdUrl ? [{ url: socialData.hdUrl, quality: "HD" }] : []),
        ...(socialData?.sdUrl ? [{ url: socialData.sdUrl, quality: "SD" }] : []),
      ];
      socialVersions.forEach((v) => {
        if (!v || !v.url || !isValidDownloadUrl(v.url)) return;
        const vUrl = stripRangeParams(v.url);
        const baseKey = vUrl.split("?")[0];
        if (seenUrls.has(baseKey)) return;
        seenUrls.add(baseKey);
        const qLabel = String(v.quality || "HD").trim();
        options.push({
          label: `${cleanTitle}, ${qLabel} MP4${durStr ? `, ${durStr}` : ""}`,
          fullLabel: `${resolvedTitle}, ${qLabel} MP4${durStr ? `, ${durStr}` : ""}`,
          shortTitle,
          quality: qLabel,
          formatDisplay: `${qLabel} • MP4`,
          url: vUrl,
          container: "MP4",
          isDirectFile: true,
          filename: `${cleanTitle}.mp4`,
        });
      });

      // B. Player streamHint fallback (e.g. Reddit shreddit-player HLS URL)
      if (mediaTarget.streamHint && isValidDownloadUrl(mediaTarget.streamHint)) {
        const hintUrl = stripRangeParams(mediaTarget.streamHint);
        const hintBase = hintUrl.split("?")[0];
        if (!seenUrls.has(hintBase)) {
          seenUrls.add(hintBase);
          const hintIsPlaylist = /\.(m3u8|mpd)(\?|$)/i.test(hintUrl);
          options.push({
            label: `${cleanTitle}, ${hintIsPlaylist ? "HLS Video + Audio" : "Direct Stream"}`,
            fullLabel: `${resolvedTitle}, ${hintIsPlaylist ? "HLS Video + Audio" : "Direct Stream"}`,
            shortTitle,
            quality: "Best",
            formatDisplay: hintIsPlaylist ? "HLS • MP4" : "Stream • MP4",
            url: hintUrl,
            container: "MP4",
            isDirectFile: !hintIsPlaylist,
            filename: `${cleanTitle}.mp4`,
          });
        }
      }

      // C. Sniffed video streams matched to THIS specific video
      matched.videoStreams.forEach((st) => {
        const sUrl = stripRangeParams(st.url);
        const baseKey = sUrl.split("?")[0];
        if (seenUrls.has(baseKey)) return;
        if (/v\.redd\.it\/.*\/DASH_/i.test(sUrl) && hasResolvedPost && /\/comments\//i.test(resolvedPageUrl)) return;

        const isPlaylist =
          /\.m3u8(\?|$)/i.test(sUrl) ||
          /\.mpd(\?|$)/i.test(sUrl) ||
          (st.contentType && (st.contentType.includes("mpegurl") || st.contentType.includes("dash+xml")));
        const bitStr = st.bitrate ? `${st.bitrate} kbps` : "";
        const dedupeKey = `${st.quality}_${bitStr}_${baseKey}`;
        if (seenKeys.has(dedupeKey)) return;
        seenUrls.add(baseKey);
        seenKeys.add(dedupeKey);

        const needsAudioMux =
          !isPlaylist &&
          /(fbcdn\.net|cdninstagram\.com|v\.redd\.it)/i.test(sUrl) &&
          Boolean(matched.pairedAudioUrl) &&
          sUrl !== matched.pairedAudioUrl;

        const detailsList = [bitStr, st.sizeFormatted].filter(Boolean);
        const detailStr = detailsList.length > 0 ? `, ${detailsList.join(", ")}` : "";

        options.push({
          label: `${cleanTitle}, ${isPlaylist ? "HLS Stream" : "MP4 file"}, ${durStr}quality ${st.quality}${detailStr}`,
          fullLabel: `${resolvedTitle}, ${isPlaylist ? "HLS Stream" : "MP4 file"}, ${durStr}quality ${st.quality}${detailStr}`,
          shortTitle,
          quality: st.quality || "HD",
          formatDisplay: `${st.quality || "HD"} • ${isPlaylist ? "HLS/MP4" : "MP4"}${st.sizeFormatted ? " (" + st.sizeFormatted + ")" : ""}`,
          url: sUrl,
          audioUrl: needsAudioMux ? matched.pairedAudioUrl : "",
          container: "MP4",
          isDirectFile: !isPlaylist,
          filename: `${cleanTitle}.mp4`,
        });
      });

      // D. Direct playing video URL from <video>.currentSrc (if real HTTP MP4 and not duplicate)
      if (directSrc && !/\.(m3u8|mpd)(\?|$)/i.test(directSrc)) {
        const directBase = directSrc.split("?")[0];
        if (!seenUrls.has(directBase)) {
          seenUrls.add(directBase);
          const vW = vid && vid.videoWidth ? vid.videoWidth : 0;
          const vH = vid && vid.videoHeight ? vid.videoHeight : 0;
          const minDim = vW > 0 && vH > 0 ? Math.min(vW, vH) : Math.max(vW, vH);
          const realQuality =
            minDim >= 1080 ? "1080p HD" : minDim >= 720 ? "720p HD" : minDim >= 480 ? "480p" : minDim > 0 ? `${minDim}p` : "HD";
          const dimStr = vW > 0 && vH > 0 ? ` (${vW}x${vH})` : "";
          const needsAudioMux =
            /(fbcdn\.net|cdninstagram\.com)/i.test(directSrc) &&
            Boolean(matched.pairedAudioUrl) &&
            directSrc !== matched.pairedAudioUrl;

          options.push({
            label: `${cleanTitle}, Playing Video${dimStr}`,
            fullLabel: `${resolvedTitle}, Playing Video${dimStr}`,
            shortTitle,
            quality: realQuality,
            formatDisplay: `${realQuality}${dimStr} • MP4`,
            url: directSrc,
            audioUrl: needsAudioMux ? matched.pairedAudioUrl : "",
            container: "MP4",
            isDirectFile: true,
            filename: `${cleanTitle}.mp4`,
          });
        }
      }

      const detectedVideoCount = options.length;

      // E. Audio-only option (only when we have a resolved video URL or detected audio/video stream)
      const bestAudioStream = matched.audioStreams[0];
      const audioSourceUrl = canQueryYtdlp
        ? resolvedPageUrl
        : matched.pairedAudioUrl ||
          (bestAudioStream && stripRangeParams(bestAudioStream.url)) ||
          (options[0] ? options[0].url : "");
      if (audioSourceUrl && isValidDownloadUrl(audioSourceUrl)) {
        const audioSizeNote = !canQueryYtdlp && bestAudioStream?.sizeFormatted ? ` (${bestAudioStream.sizeFormatted})` : "";
        options.push({
          label: `${cleanTitle}, MP3 Audio (Highest Quality)`,
          fullLabel: `${resolvedTitle}, MP3 Audio (Highest Quality)`,
          shortTitle,
          quality: "Audio",
          formatDisplay: `MP3 Audio${audioSizeNote}`,
          url: audioSourceUrl,
          container: "MP3",
          isDirectFile: false,
          filename: `${cleanTitle}.mp3`,
        });
      }

      // F. Thumbnail / Cover JPG
      const poster = mediaTarget.thumbnail || socialData?.thumbnail || (vid && vid.poster);
      if (poster && isValidDownloadUrl(poster)) {
        options.push({
          label: `${cleanTitle}, Thumbnail Cover Image (JPG)`,
          fullLabel: `${resolvedTitle}, Thumbnail Cover Image (JPG)`,
          shortTitle,
          quality: "Thumbnail",
          formatDisplay: "Cover JPG",
          url: poster,
          container: "JPG",
          isDirectFile: true,
          filename: `${cleanTitle.slice(0, 45)}_cover.jpg`,
        });
      }

      // G. If no video stream has been detected yet, show truthful status row instead of fake qualities
      if (detectedVideoCount === 0) {
        options.unshift({
          isInfoOnly: true,
          shortTitle: cleanTitle,
          formatDisplay: canQueryYtdlp ? "Checking formats…" : "Play 1s or Open Post",
          label: canQueryYtdlp
            ? "Checking exact available qualities for this video..."
            : "Play video briefly to detect streams, or open the video post directly",
        });
      }
    }
    } catch (err) {
      console.warn("ZR: error building formats, falling back:", err);
      if (options.length === 0) {
        if (isYouTubeHost || canQueryYtdlp) {
          options.push(
            { shortTitle: resolvedTitle, label: `${resolvedTitle}, Best Available (MP4)`, quality: "Best", formatDisplay: "Best • MP4", url: resolvedPageUrl, container: "MP4" },
            { shortTitle: resolvedTitle, label: `${resolvedTitle}, MP3 Audio`, quality: "Audio", formatDisplay: "MP3 Audio", url: resolvedPageUrl, container: "MP3" }
          );
        } else {
          options.push({
            isInfoOnly: true,
            shortTitle: resolvedTitle || "Video",
            formatDisplay: "Play 1s or Open Post",
            label: "Play video briefly to detect streams, or open post directly",
          });
        }
      }
    }

    if (!stillOpen()) return;

    const renderDropdownPanel = (optionsToRender, isRefreshing) => {
      if (!stillOpen()) return;
      // Fill the already-open panel
      const dropdown = shell;
      dropdown.innerHTML = "";
      Object.assign(dropdown.style, {
        position: "fixed",
        zIndex: "2147483647",
        background: "#ffffff",
        border: "1px solid #717171",
        boxShadow: "0 4px 16px rgba(0,0,0,0.35)",
        borderRadius: "2px",
        minWidth: "380px",
        maxWidth: "640px",
        fontFamily: 'Tahoma, "Segoe UI", Arial, sans-serif',
        fontSize: "12px",
        color: "#0f172a",
        direction: "ltr",
        userSelect: "none",
        overflow: "hidden",
      });

      // Top Header: "Download all"
      const header = document.createElement("div");
      Object.assign(header.style, {
        padding: "6px 12px",
        fontWeight: "700",
        fontSize: "12px",
        color: "#1e293b",
        background: "#f1f5f9",
        borderBottom: "1px solid #cbd5e1",
        cursor: "pointer",
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: "8px",
      });
      const headerTitle = document.createElement("span");
      headerTitle.innerText = "Download all";
      header.appendChild(headerTitle);
      if (isRefreshing) {
        const syncBadge = document.createElement("span");
        syncBadge.innerText = "Checking exact sizes…";
        Object.assign(syncBadge.style, {
          fontSize: "10px",
          fontWeight: "500",
          color: "#64748b",
        });
        header.appendChild(syncBadge);
      }
      header.addEventListener("mouseenter", () => {
        header.style.background = "#e2e8f0";
      });
      header.addEventListener("mouseleave", () => {
        header.style.background = "#f1f5f9";
      });
      header.addEventListener("click", (e) => {
        e.stopPropagation();
        const firstReal = optionsToRender.find((o) => o && !o.isInfoOnly);
        if (!firstReal) {
          showToast(
            "ZR Downloader ℹ️",
            "Play the video briefly so streams can be detected, or open the video post directly.",
            "info"
          );
          return;
        }
        hideDropdown();
        const isLowSpace = Boolean(cachedLowDiskSpace);
        const payload = {
          action: "SEND_TO_ZR",
          url: stripRangeParams(firstReal.url || mediaTarget.url),
          filename: firstReal.filename || mediaTarget.title,
          quality: firstReal.quality || "Best",
          formatId: firstReal.formatId || "",
          audioUrl: firstReal.audioUrl || "",
          autoStart: true,
          lowDiskSpace: isLowSpace,
          referrer:
            !isYouTubeHost && hasResolvedPost && resolvedPageUrl
              ? resolvedPageUrl
              : window.location.href,
          isDirectFile: Boolean(firstReal.isDirectFile),
        };
        const handleResponse = (resp) => {
          if (resp && resp.success) {
            showToast(
              "ZR Downloader 🚀",
              "Starting Best Quality download in ZR Downloader...",
              "success"
            );
          } else {
            const reasonMsg =
              resp?.reason === "unauthorized"
                ? "Token mismatch: open ZR Downloader → Preferences → copy pair token into the extension popup"
                : "ZR Downloader is not running";
            showToast("ZR Downloader ⚠️", reasonMsg, "error");
          }
        };
        try {
          chrome.runtime.sendMessage(payload, (resp) => {
            if (chrome.runtime.lastError) {
              chrome.runtime.sendMessage({ ...payload, action: "SEND_TO_GDM" }, handleResponse);
            } else {
              handleResponse(resp);
            }
          });
        } catch (err) {
          try {
            chrome.runtime.sendMessage({ ...payload, action: "SEND_TO_GDM" }, handleResponse);
          } catch {}
        }
      });
      dropdown.appendChild(header);

      // Format list
      const list = document.createElement("div");
      list.style.maxHeight = "360px";
      list.style.overflowY = "auto";

      optionsToRender.forEach((opt, idx) => {
        const item = document.createElement("div");
        item.title = opt.fullLabel || opt.label;
        const isInfoRow = Boolean(opt.isInfoOnly);
        Object.assign(item.style, {
          padding: "6px 14px",
          fontSize: "12px",
          color: isInfoRow ? "#64748b" : "#0f172a",
          cursor: isInfoRow ? "default" : "pointer",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "10px",
          borderBottom: "1px solid #f1f5f9",
          transition: "background 0.08s ease, color 0.08s ease",
        });

        const titleSpan = document.createElement("span");
        titleSpan.innerText = isInfoRow
          ? (opt.shortTitle || getShortTitle(mediaTarget.title, 24))
          : `${idx + 1}. ${opt.shortTitle || getShortTitle(opt.filename || mediaTarget.title, 24)}`;
        Object.assign(titleSpan.style, {
          whiteSpace: "nowrap",
          overflow: "hidden",
          textOverflow: "ellipsis",
          flex: "1",
          minWidth: "0",
          maxWidth: "250px",
        });

        const isPremBadge = Boolean(opt.isPremium || /premium/i.test(opt.quality || opt.formatDisplay || ""));
        const formatSpan = document.createElement("span");
        formatSpan.innerText = opt.formatDisplay || opt.quality;
        Object.assign(formatSpan.style, {
          whiteSpace: "nowrap",
          fontWeight: isInfoRow ? "600" : "700",
          fontSize: "11px",
          padding: "2px 8px",
          borderRadius: "4px",
          background: isInfoRow
            ? "rgba(100, 116, 139, 0.1)"
            : isPremBadge
            ? "rgba(217, 119, 6, 0.14)"
            : "rgba(37, 99, 235, 0.08)",
          color: isInfoRow ? "#475569" : isPremBadge ? "#b45309" : "#2563eb",
          flexShrink: "0",
        });

        item.appendChild(titleSpan);
        item.appendChild(formatSpan);

        if (!isInfoRow) {
          item.addEventListener("mouseenter", () => {
            item.style.background = "#2563eb";
            item.style.color = "#ffffff";
            formatSpan.style.background = "rgba(255, 255, 255, 0.25)";
            formatSpan.style.color = "#ffffff";
          });
          item.addEventListener("mouseleave", () => {
            item.style.background = "transparent";
            item.style.color = "#0f172a";
            formatSpan.style.background = isPremBadge
              ? "rgba(217, 119, 6, 0.14)"
              : "rgba(37, 99, 235, 0.08)";
            formatSpan.style.color = isPremBadge ? "#b45309" : "#2563eb";
          });
        }

        item.addEventListener("click", (e) => {
          e.stopPropagation();
          e.preventDefault();
          if (isInfoRow) return;
          hideDropdown();
          if (activeGrabberButton) {
            activeGrabberButton.style.display = "none";
          }
          const isLowSpace = Boolean(cachedLowDiskSpace);
          const payload = {
            action: "SEND_TO_ZR",
            url: stripRangeParams(opt.url || mediaTarget.url),
            filename: opt.filename || mediaTarget.title,
            quality: opt.quality,
            formatId: opt.formatId || "",
            audioUrl: opt.audioUrl || "",
            autoStart: true,
            container:
              opt.container || (opt.quality === "Audio" ? "MP3" : "MP4"),
            referrer:
              !isYouTubeHost && hasResolvedPost && resolvedPageUrl
                ? resolvedPageUrl
                : window.location.href,
            isDirectFile: Boolean(opt.isDirectFile),
            lowDiskSpace: isLowSpace,
          };
          const handleResponse = (resp) => {
            if (resp && resp.success) {
              showToast(
                "ZR Downloader 🚀",
                `Starting ${opt.quality} download in ZR Downloader...`,
                "success"
              );
            } else {
              const reasonMsg =
                resp?.reason === "unauthorized"
                  ? "Token mismatch: open ZR Downloader → Preferences → copy pair token into the extension popup"
                  : "ZR Downloader is not running";
              showToast("ZR Downloader ⚠️", reasonMsg, "error");
            }
          };
          try {
            chrome.runtime.sendMessage(payload, (resp) => {
              if (chrome.runtime.lastError) {
                chrome.runtime.sendMessage({ ...payload, action: "SEND_TO_GDM" }, handleResponse);
              } else {
                handleResponse(resp);
              }
            });
          } catch (err) {
            try {
              chrome.runtime.sendMessage({ ...payload, action: "SEND_TO_GDM" }, handleResponse);
            } catch {}
          }
        });

        list.appendChild(item);
      });

      dropdown.appendChild(list);

      // Position directly beneath the grabber button
      const btnRect = anchorBtn.getBoundingClientRect();
      const top = Math.min(window.innerHeight - 200, btnRect.bottom + 2);
      if (btnRect.left < window.innerWidth / 2) {
        dropdown.style.left = `${Math.max(8, btnRect.left)}px`;
        dropdown.style.right = "auto";
      } else {
        dropdown.style.right = `${Math.max(
          8,
          window.innerWidth - btnRect.right
        )}px`;
        dropdown.style.left = "auto";
      }
      dropdown.style.top = `${top}px`;

      if (!dropdown.isConnected) {
        (document.fullscreenElement || document.webkitFullscreenElement || document.body).appendChild(dropdown);
      }
      activeDropdown = dropdown;
    };

    if (isYouTubeHost || isKickHost) {
      renderDropdownPanel(options, false);
      // Asynchronously fetch exact formats from yt-dlp backend in the background to refine sizes and streams
      if (ZR_FORMAT_HOSTS.test(hostname)) {
        fetchRealFormats(pageUrl)
          .then((lateInfo) => {
            if (!stillOpen()) return;
            if (lateInfo) {
              const lateBuilt = buildRealFormatOptions(
                lateInfo,
                pageUrl,
                title,
                durStr
              );
              if (lateBuilt.length) {
                renderDropdownPanel(lateBuilt, false);
              }
            }
          })
          .catch(() => {});
      }
    } else {
      renderDropdownPanel(options, canQueryYtdlp);
      if (canQueryYtdlp) {
        fetchRealFormats(resolvedPageUrl)
          .then((lateInfo) => {
            if (!stillOpen()) return;
            const lateBuilt = lateInfo
              ? buildRealFormatOptions(lateInfo, resolvedPageUrl, resolvedTitle, durStr)
              : [];
            if (lateBuilt.length > 0) {
              renderDropdownPanel(lateBuilt, false);
              return;
            }
            const realOpts = options.filter((o) => o && !o.isInfoOnly);
            const hasVideoOpt = realOpts.some((o) => o.container === "MP4");
            if (!hasVideoOpt) {
              realOpts.unshift({
                label: `${resolvedTitle}, Best Available (MP4 Video + Audio)`,
                fullLabel: `${resolvedTitle}, Best Available (MP4 Video + Audio)`,
                shortTitle: getShortTitle(resolvedTitle, 28),
                quality: "Best",
                formatDisplay: "Best • MP4",
                url: resolvedPageUrl,
                container: "MP4",
                isDirectFile: false,
                filename: `${resolvedTitle.slice(0, 65).trim()}.mp4`,
              });
            }
            renderDropdownPanel(realOpts, false);
          })
          .catch(() => {
            if (!stillOpen()) return;
            const realOpts = options.filter((o) => o && !o.isInfoOnly);
            if (realOpts.length > 0) {
              renderDropdownPanel(realOpts, false);
            }
          });
      }
    }
  }

  // ---------------------------------------------------------------------------
  // IDM-Style Floating Video Grabber Overlay (Draggable & Repositionable)
  // ---------------------------------------------------------------------------
  let isDraggingGrabber = false;
  let dragStartX = 0;
  let dragStartY = 0;
  let dragStartBtnLeft = 0;
  let dragStartBtnTop = 0;
  let hasDragged = false;
  let userCustomOffset = null;

  function ensureGrabberContainer() {
    const fsEl =
      document.fullscreenElement || document.webkitFullscreenElement;
    if (fsEl) {
      if (activeGrabberButton && activeGrabberButton.parentElement !== fsEl) {
        fsEl.appendChild(activeGrabberButton);
      }
    } else {
      if (
        activeGrabberButton &&
        activeGrabberButton.parentElement !== document.body
      ) {
        document.body.appendChild(activeGrabberButton);
      }
    }
  }

  function createVideoGrabber() {
    if (activeGrabberButton && document.contains(activeGrabberButton)) return;

    const existing = document.getElementById("zr-floating-grabber");
    if (existing) {
      activeGrabberButton = existing;
      return;
    }

    const btn = document.createElement("div");
    btn.id = "zr-floating-grabber";
    btn.innerHTML = `
      <div style="display:flex;align-items:center;gap:5px;padding:0 2px;">
        <span style="display:inline-flex;align-items:center;color:#64748b;cursor:grab;font-size:12px;padding:0 2px;user-select:none;" title="Drag to move" id="zr-drag-handle">⠿</span>
        <img src="${chrome.runtime.getURL("icons/icon32.png")}" width="14" height="14" alt="" style="display:block;border-radius:3px;flex-shrink:0;" onerror="this.style.display='none';" id="zr-brand-icon" />
        <span style="display:inline-block;color:#16a34a;font-size:12px;font-weight:900;text-shadow:0 1px 1px rgba(0,0,0,0.25);" id="zr-play-icon">▶</span>
        <span style="font-size:12px;font-weight:800;letter-spacing:0.2px;font-family:Arial,Tahoma,sans-serif;color:#dc2626;text-shadow:0 1px 0 #ffffff;white-space:nowrap;cursor:pointer;" id="zr-download-text">Download this video</span>
        <span style="font-size:10px;padding:0 4px;cursor:pointer;color:#334155;border-left:1px solid #cbd5e1;" title="Choose quality & format" id="zr-arrow-btn">▼</span>
        <span style="font-size:11px;color:#475569;font-weight:bold;margin-left:4px;padding:0 4px;border-left:1px solid #94a3b8;cursor:pointer;" title="ZR Downloader" id="zr-help-btn">?</span>
        <span style="font-size:11px;color:#475569;font-weight:bold;padding:0 2px;cursor:pointer;" title="Hide overlay" id="zr-close-btn">✕</span>
      </div>
    `;

    Object.assign(btn.style, {
      position: "fixed",
      zIndex: "2147483647",
      display: "none",
      alignItems: "center",
      padding: "4px 8px",
      borderRadius: "4px",
      background:
        "linear-gradient(180deg, #ffffff 0%, #f1f5f9 50%, #e2e8f0 100%)",
      border: "1px solid #64748b",
      boxShadow:
        "0 2px 8px rgba(0,0,0,0.4), inset 0 1px 0 rgba(255,255,255,0.9)",
      cursor: "pointer",
      userSelect: "none",
      transition: "opacity 0.15s ease, transform 0.1s ease",
      opacity: "0",
      pointerEvents: "none",
      direction: "ltr",
    });

    btn.addEventListener("mouseenter", () => {
      clearTimeout(hideTimer);
      btn.style.transform = "scale(1.02)";
      btn.style.borderColor = "#2563eb";
      btn.style.boxShadow =
        "0 3px 12px rgba(37,99,235,0.45), inset 0 1px 0 #ffffff";
    });

    btn.addEventListener("mouseleave", () => {
      btn.style.transform = "scale(1)";
      btn.style.borderColor = "#64748b";
      btn.style.boxShadow =
        "0 2px 8px rgba(0,0,0,0.4), inset 0 1px 0 rgba(255,255,255,0.9)";
      scheduleHide();
    });

    btn.addEventListener("mousedown", (e) => {
      if (e.button !== 0) return;
      if (
        e.target &&
        (e.target.id === "zr-close-btn" ||
          e.target.id === "zr-help-btn" ||
          e.target.id === "zr-arrow-btn")
      )
        return;
      isDraggingGrabber = true;
      hasDragged = false;
      dragStartX = e.clientX;
      dragStartY = e.clientY;
      const r = btn.getBoundingClientRect();
      dragStartBtnLeft = r.left;
      dragStartBtnTop = r.top;
      btn.style.cursor = "grabbing";
      clearTimeout(hideTimer);
    });

    btn.addEventListener("click", (e) => {
      if (hasDragged) {
        e.stopPropagation();
        e.preventDefault();
        return;
      }
      const target = e.target;
      if (target && target.id === "zr-close-btn") {
        e.stopPropagation();
        e.preventDefault();
        hideDropdown();
        btn.style.display = "none";
        isPermanentlyDismissed = true;
        setTimeout(() => {
          isPermanentlyDismissed = false;
        }, 8000);
        return;
      }
      if (target && target.id === "zr-help-btn") {
        e.stopPropagation();
        e.preventDefault();
        showToast(
          "ZR Downloader 🚀",
          "High-Speed HTTP & Media Extractor",
          "info"
        );
        return;
      }

      e.stopPropagation();
      e.preventDefault();

      const mediaTarget = extractMediaTarget(
        currentTargetVideo || currentTargetContainer
      );

      // Open format selector dropdown
      showFormatDropdown(btn, mediaTarget);
    });

    document.body.appendChild(btn);
    activeGrabberButton = btn;
  }

  document.addEventListener(
    "mousemove",
    (e) => {
      if (!isDraggingGrabber || !activeGrabberButton) return;
      const dx = e.clientX - dragStartX;
      const dy = e.clientY - dragStartY;
      if (Math.abs(dx) > 3 || Math.abs(dy) > 3) {
        hasDragged = true;
        clearTimeout(hideTimer);
        const newLeft = Math.max(
          8,
          Math.min(
            window.innerWidth - activeGrabberButton.offsetWidth - 8,
            dragStartBtnLeft + dx
          )
        );
        const newTop = Math.max(
          8,
          Math.min(
            window.innerHeight - activeGrabberButton.offsetHeight - 8,
            dragStartBtnTop + dy
          )
        );
        activeGrabberButton.style.left = `${newLeft}px`;
        activeGrabberButton.style.top = `${newTop}px`;
        activeGrabberButton.style.right = "auto";
        userCustomOffset = { relX: newLeft, relY: newTop, isAbsolute: true };
      }
    },
    { passive: true }
  );

  document.addEventListener("mouseup", () => {
    if (isDraggingGrabber && activeGrabberButton) {
      isDraggingGrabber = false;
      activeGrabberButton.style.cursor = "pointer";
    }
  });

  function scheduleHide() {
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      if (activeDropdown) return;
      if (activeGrabberButton && !activeGrabberButton.matches(":hover")) {
        activeGrabberButton.style.opacity = "0";
        activeGrabberButton.style.pointerEvents = "none";
        setTimeout(() => {
          if (
            activeGrabberButton &&
            activeGrabberButton.style.opacity === "0"
          ) {
            activeGrabberButton.style.display = "none";
          }
        }, 160);
      }
    }, 1800);
  }

  function positionGrabber(video, container) {
    if (isPermanentlyDismissed || isDraggingGrabber) return;
    createVideoGrabber();
    ensureGrabberContainer();

    currentTargetVideo = video;
    currentTargetContainer =
      container ||
      closestAcrossShadow(
        video,
        "shreddit-player, shreddit-player-2, [data-testid='videoPlayer'], [data-testid='videoComponent'], article"
      ) ||
      (video ? video.parentElement : null);
    clearTimeout(hideTimer);

    // Prefer the video element's bounding rect; fall back to player container if video rect is empty (e.g. Twitter/Reddit lazy containers)
    let rect = video ? video.getBoundingClientRect() : null;
    if ((!rect || rect.width < 100 || rect.height < 60) && container) {
      rect = container.getBoundingClientRect();
    }

    if (!rect || rect.width < 100 || rect.height < 60) return;

    const fsEl =
      document.fullscreenElement || document.webkitFullscreenElement;

    if (fsEl && fsEl.contains(activeGrabberButton)) {
      activeGrabberButton.style.position = "absolute";
      activeGrabberButton.style.top = "18px";
      activeGrabberButton.style.right = "18px";
      activeGrabberButton.style.left = "auto";
    } else if (userCustomOffset) {
      activeGrabberButton.style.position = "fixed";
      let top = 12;
      let left = 12;
      if (userCustomOffset.isAbsolute) {
        top = Math.max(
          8,
          Math.min(window.innerHeight - 50, userCustomOffset.relY)
        );
        left = Math.max(
          8,
          Math.min(window.innerWidth - 180, userCustomOffset.relX)
        );
      } else {
        top = Math.max(
          8,
          Math.min(window.innerHeight - 50, rect.top + userCustomOffset.relY)
        );
        left = Math.max(
          8,
          Math.min(window.innerWidth - 180, rect.left + userCustomOffset.relX)
        );
      }
      activeGrabberButton.style.top = `${top}px`;
      activeGrabberButton.style.left = `${left}px`;
      activeGrabberButton.style.right = "auto";
    } else {
      activeGrabberButton.style.position = "fixed";
      const top = Math.max(
        12,
        Math.min(window.innerHeight - 50, rect.top + 10)
      );
      const right = Math.max(
        12,
        Math.min(window.innerWidth - 180, window.innerWidth - rect.right + 10)
      );

      activeGrabberButton.style.top = `${top}px`;
      activeGrabberButton.style.right = `${right}px`;
      activeGrabberButton.style.left = "auto";
    }

    activeGrabberButton.style.display = "flex";
    activeGrabberButton.style.opacity = "1";
    activeGrabberButton.style.pointerEvents = "auto";
    try {
      const target = extractMediaTarget(video || currentTargetContainer);
      prefetchFormatsForPage(target?.url);
    } catch (e) {}
  }

  // ---------------------------------------------------------------------------
  // Global Detection & Hover Logic
  // ---------------------------------------------------------------------------
  let lastCheckTime = 0;
  function handleGlobalPointerMove(e) {
    const now = Date.now();
    if (now - lastCheckTime < 60) return;
    lastCheckTime = now;

    if (isDraggingGrabber || isPermanentlyDismissed) return;

    const x = e.clientX;
    const y = e.clientY;

    // 1. Keep open if over button or dropdown
    if (activeGrabberButton && activeGrabberButton.style.display !== "none") {
      const btnRect = activeGrabberButton.getBoundingClientRect();
      const dropRect = activeDropdown
        ? activeDropdown.getBoundingClientRect()
        : null;

      const overBtn =
        x >= btnRect.left - 20 &&
        x <= btnRect.right + 20 &&
        y >= btnRect.top - 20 &&
        y <= btnRect.bottom + 20;

      const overDrop =
        dropRect &&
        x >= dropRect.left - 10 &&
        x <= dropRect.right + 10 &&
        y >= dropRect.top - 10 &&
        y <= dropRect.bottom + 10;

      if (overBtn || overDrop) {
        clearTimeout(hideTimer);
        return;
      }
    }

    const hostname = window.location.hostname;

    // 2. YouTube Special Fast-Path
    if (hostname.includes("youtube.com") || hostname.includes("youtu.be")) {
      const ytPlayer = document.querySelector(
        "#movie_player, .html5-video-player"
      );
      if (ytPlayer) {
        const ytRect = ytPlayer.getBoundingClientRect();
        if (
          x >= ytRect.left &&
          x <= ytRect.right &&
          y >= ytRect.top &&
          y <= ytRect.bottom &&
          ytRect.width > 200 &&
          ytRect.height > 120
        ) {
          const vid = ytPlayer.querySelector("video");
          if (vid) {
            positionGrabber(vid, ytPlayer);
            return;
          }
        }
      }
    }

    // 3. Instagram Special Fast-Path (covers Reels, Feed, Stories)
    if (hostname.includes("instagram.com")) {
      const igVideos = document.querySelectorAll("video");
      for (let i = 0; i < igVideos.length; i++) {
        const v = igVideos[i];
        const r = v.getBoundingClientRect();
        if (r.width < 100 || r.height < 60) continue;
        if (
          x >= r.left - 10 &&
          x <= r.right + 10 &&
          y >= r.top - 10 &&
          y <= r.bottom + 10
        ) {
          positionGrabber(v, v);
          return;
        }
      }
    }

    // 3.5 Reddit & Twitter/X Shadow DOM & Wrapper Fast-Path
    if (
      hostname.includes("reddit.com") ||
      hostname.includes("twitter.com") ||
      hostname.includes("x.com")
    ) {
      const players = document.querySelectorAll(
        "shreddit-player, shreddit-player-2, [data-testid='videoPlayer'], [data-testid='videoComponent']"
      );
      for (let i = 0; i < players.length; i++) {
        const p = players[i];
        const r = p.getBoundingClientRect();
        if (r.width < 120 || r.height < 80) continue;
        if (
          x >= r.left &&
          x <= r.right &&
          y >= r.top &&
          y <= r.bottom
        ) {
          const innerVid =
            (p.shadowRoot && p.shadowRoot.querySelector("video")) ||
            p.querySelector("video") ||
            null;
          positionGrabber(innerVid, p);
          return;
        }
      }
    }

    // 4. Scan all HTML5 video elements across any website (including Shadow DOM)
    const videos = collectAllVideos();
    let foundHovered = false;

    for (let i = 0; i < videos.length; i++) {
      const vid = videos[i];
      const rect = vid.getBoundingClientRect();
      if (rect.width < 120 || rect.height < 80) continue;

      if (
        x >= rect.left &&
        x <= rect.right &&
        y >= rect.top &&
        y <= rect.bottom
      ) {
        positionGrabber(vid, vid);
        foundHovered = true;
        break;
      }
    }

    if (!foundHovered) {
      scheduleHide();
    }
  }

  // Bind global pointer listeners
  window.addEventListener("mousemove", handleGlobalPointerMove, {
    passive: true,
  });
  window.addEventListener("pointermove", handleGlobalPointerMove, {
    passive: true,
  });

  // When ANY video starts playing (even inside Shadow DOM), show the grabber
  window.addEventListener(
    "play",
    (e) => {
      const target = (e.composedPath && e.composedPath()[0]) || e.target;
      if (target && target.tagName === "VIDEO") {
        positionGrabber(target, target);
        setTimeout(scheduleHide, 4000);
      }
    },
    true
  );

  // Fullscreen support
  document.addEventListener("fullscreenchange", ensureGrabberContainer);
  document.addEventListener("webkitfullscreenchange", ensureGrabberContainer);

  // Periodic check to attach to playing video on Instagram / Twitter / Reddit / social feeds
  setInterval(() => {
    const h = window.location.hostname;
    if (
      h.includes("instagram.com") ||
      h.includes("twitter.com") ||
      h.includes("x.com") ||
      h.includes("reddit.com") ||
      h.includes("facebook.com") ||
      h.includes("tiktok.com")
    ) {
      const playing = collectAllVideos().find(
        (v) => !v.paused && v.currentTime > 0
      );
      if (playing && (!activeGrabberButton || activeGrabberButton.style.display === "none")) {
        const r = playing.getBoundingClientRect();
        if (r.width >= 100 && r.height >= 60 && r.top >= 0 && r.bottom <= window.innerHeight) {
          positionGrabber(playing, playing);
          setTimeout(scheduleHide, 4000);
        }
      }
    }
    createVideoGrabber();
  }, 2500);

  // Message listener from background & popup
  chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (request.action === "GET_LAST_CLICKED_MEDIA") {
      const target = extractMediaTarget(
        currentTargetVideo || currentTargetContainer || lastRightClickedElement
      );
      sendResponse({
        url: target.url,
        title: target.title,
        isDirectFile: Boolean(target.isDirectFile),
        isImage: Boolean(target.isImage),
      });
      return true;
    }

    if (request.action === "SHOW_TOAST") {
      showToast(request.title, request.message, request.status);
    }
  });

  // Modern In-Page Toast Notification
  function showToast(title, message, status = "info") {
    let container = document.getElementById("zr-toast-container");
    if (!container) {
      container = document.createElement("div");
      container.id = "zr-toast-container";
      Object.assign(container.style, {
        position: "fixed",
        bottom: "24px",
        right: "24px",
        zIndex: "2147483647",
        display: "flex",
        flexDirection: "column",
        gap: "8px",
        pointerEvents: "none",
        direction: "ltr",
      });
      document.body.appendChild(container);
    }

    const toast = document.createElement("div");
    Object.assign(toast.style, {
      display: "flex",
      alignItems: "center",
      gap: "10px",
      padding: "10px 14px",
      borderRadius: "8px",
      background: "#0f172a",
      color: "#f8fafc",
      boxShadow:
        "0 8px 24px rgba(0,0,0,0.5), 0 0 0 1px rgba(255,255,255,0.1)",
      borderLeft:
        status === "success" ? "4px solid #10b981" : "4px solid #3b82f6",
      fontFamily:
        "-apple-system, BlinkMacSystemFont, Segoe UI, Roboto, sans-serif",
      fontSize: "12px",
      transition: "all 0.25s ease",
      opacity: "0",
      transform: "translateY(12px)",
      pointerEvents: "auto",
    });

    toast.innerHTML = `
      <span style="font-size:18px;">${status === "success" ? "✅" : "🚀"}</span>
      <div>
        <div style="font-weight:700;font-size:12px;color:#ffffff;">${title}</div>
        <div style="font-size:11px;color:#cbd5e1;">${message}</div>
      </div>
    `;

    container.appendChild(toast);

    requestAnimationFrame(() => {
      toast.style.opacity = "1";
      toast.style.transform = "translateY(0)";
    });

    setTimeout(() => {
      toast.style.opacity = "0";
      toast.style.transform = "translateY(8px)";
      setTimeout(() => toast.remove(), 300);
    }, 3500);
  }

  // Proactively warm format cache on page load and YouTube SPA navigation
  setTimeout(prefetchFormatsForPage, 300);
  window.addEventListener("yt-navigate-finish", () => setTimeout(prefetchFormatsForPage, 150));
  window.addEventListener("yt-page-data-updated", () => setTimeout(prefetchFormatsForPage, 150));
  window.addEventListener("popstate", () => setTimeout(prefetchFormatsForPage, 150));
})();
