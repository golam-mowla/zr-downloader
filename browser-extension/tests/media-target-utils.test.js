import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import "../media-target-utils.js";

const {
  canonicalFacebookVideoUrl,
  canonicalInstagramVideoUrl,
  resolveVideoPageUrl,
} = globalThis.ZRMediaTargetUtils;

test("Facebook root and noscript URLs are never treated as a video permalink", () => {
  assert.equal(canonicalFacebookVideoUrl("https://www.facebook.com/?_fb_noscript=1"), "");
  assert.equal(canonicalFacebookVideoUrl("https://www.facebook.com/"), "");
});

test("Facebook watch and reel links preserve the video identifier and drop tracking", () => {
  assert.equal(
    canonicalFacebookVideoUrl("https://www.facebook.com/watch/?v=987&__tn__=abc"),
    "https://www.facebook.com/watch?v=987"
  );
  assert.equal(
    canonicalFacebookVideoUrl("https://www.facebook.com/reel/123456/?mibextid=xyz"),
    "https://www.facebook.com/reel/123456"
  );
});

test("a Facebook feed card permalink wins when the current page is the home feed", () => {
  assert.equal(
    resolveVideoPageUrl("facebook", "https://www.facebook.com/?_fb_noscript=1", [
      "https://www.facebook.com/",
      "https://www.facebook.com/share/v/abc123/?mibextid=xyz",
    ]),
    "https://www.facebook.com/share/v/abc123"
  );
});

test("Instagram only accepts a specific post or reel URL", () => {
  assert.equal(canonicalInstagramVideoUrl("https://www.instagram.com/"), "");
  assert.equal(
    resolveVideoPageUrl("instagram", "https://www.instagram.com/", [
      "https://www.instagram.com/reel/C9AbcD/?igsh=tracking",
    ]),
    "https://www.instagram.com/reel/C9AbcD/"
  );
});

test("Chrome and Firefox load the target resolver before the content script", () => {
  for (const manifestPath of ["browser-extension/manifest.json", "firefox-extension/manifest.json"]) {
    const manifest = JSON.parse(readFileSync(new URL(`../../${manifestPath}`, import.meta.url), "utf8"));
    const contentScript = manifest.content_scripts.find((entry) => entry.js?.includes("content.js"));
    assert.ok(contentScript, `${manifestPath} should have a content script`);
    assert.ok(
      contentScript.js.indexOf("media-target-utils.js") >= 0 &&
        contentScript.js.indexOf("media-target-utils.js") < contentScript.js.indexOf("content.js"),
      `${manifestPath} should load the resolver first`
    );
  }
});
