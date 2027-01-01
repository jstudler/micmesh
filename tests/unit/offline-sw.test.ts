import { describe, expect, it } from "vitest";
import { injectManifest, precacheUrls } from "../../src/offline/precache";
import { routeOf } from "../../src/offline/routes";

const ORIGIN = "https://micmesh.app";
const PRECACHED = new Set(["/", "/assets/index-abc.js", "/assets/align.worker-def.js"]);

describe("precacheUrls", () => {
  it("lists build files, caching index.html as the root and skipping the worker itself and config files", () => {
    const urls = precacheUrls([
      "index.html",
      "assets/index-abc.js",
      "assets/index-abc.js.map",
      "assets\\mix.worklet-x.js",
      "sw.js",
      "_headers",
      "_redirects",
      ".vite/manifest.json",
      "favicon.svg",
    ]);
    expect(urls).toEqual(["/", "/assets/index-abc.js", "/assets/mix.worklet-x.js", "/favicon.svg"]);
  });
});

describe("injectManifest", () => {
  it("replaces the quoted placeholder with a JSON string literal", () => {
    const manifest = { version: "v1", urls: ["/", "/a$&.js"] };
    const code = injectManifest("var m=JSON.parse(`__MICMESH_PRECACHE__`);", manifest)!;
    const literal = code.match(/^var m=JSON\.parse\((".*")\);$/)![1];
    expect(JSON.parse(JSON.parse(literal) as string)).toEqual(manifest);
    expect(injectManifest("var m=1;", manifest)).toBeUndefined();
  });
});

describe("routeOf", () => {
  const route = (url: string, method = "GET", mode = "cors") => routeOf(url, method, mode, ORIGIN, PRECACHED);

  it("serves precached build files and navigations", () => {
    expect(route(`${ORIGIN}/assets/align.worker-def.js`, "GET", "same-origin")).toBe("precache");
    expect(route(`${ORIGIN}/host`, "GET", "navigate")).toBe("navigate");
    expect(route(`${ORIGIN}/join/ABCDEF`, "GET", "navigate")).toBe("navigate");
  });

  it("leaves the API, other methods, other origins and unknown files to the network", () => {
    expect(route(`${ORIGIN}/api/session/ABCDEF`)).toBeNull();
    expect(route(`${ORIGIN}/api/session/ABCDEF/ws`, "GET", "navigate")).toBeNull();
    expect(route(`${ORIGIN}/api`, "GET", "navigate")).toBeNull();
    expect(route(`${ORIGIN}/assets/index-abc.js`, "POST")).toBeNull();
    expect(route(`${ORIGIN}/host`, "HEAD", "navigate")).toBeNull();
    expect(route("https://evil.example/assets/index-abc.js")).toBeNull();
    expect(route("https://evil.example/", "GET", "navigate")).toBeNull();
    expect(route(`${ORIGIN}/assets/other.js`)).toBeNull();
    expect(route(`${ORIGIN}/assets/index-abc.js?v=2`)).toBeNull();
    expect(route("not a url")).toBeNull();
  });
});
