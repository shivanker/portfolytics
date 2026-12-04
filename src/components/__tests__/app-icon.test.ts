import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import manifest from "@/app/manifest";
import { APP_ICONS } from "@/lib/ui/app-icons";
import { colors } from "@/lib/ui/tokens";

const repoFile = (path: string) => fileURLToPath(new URL(`../../../${path}`, import.meta.url));

/** Width, height, and whether the image has an alpha channel, from a PNG's header. */
function pngHeader(path: string) {
  const bytes = readFileSync(repoFile(path));
  expect(bytes.subarray(0, 8).toString("hex"), path).toBe("89504e470d0a1a0a");
  expect(bytes.subarray(12, 16).toString("latin1"), path).toBe("IHDR");
  const colourType = bytes.readUInt8(25);
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20), alpha: colourType === 4 || colourType === 6 };
}

/** Every source file under a directory, tests left out. */
function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "__tests__" ? [] : sourceFiles(path);
    return /\.(ts|tsx|js|mjs)$/.test(entry.name) ? [path] : [];
  });
}

describe("app icon", () => {
  it("is the brand mark in the brand colours, served by the App Router icon convention", () => {
    const svg = readFileSync(fileURLToPath(new URL("../../app/icon.svg", import.meta.url)), "utf8");
    expect(svg).toMatch(/^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 32 32"/);
    expect(svg).toContain(`fill="${colors["brand-bed"]}"`);
    expect(svg).toContain(`stroke="${colors["brand-mark"]}"`);
    expect(svg.match(/<path d="M\d+ 24V14l6-6"\/>/g)).toHaveLength(3);
  });
});

describe("installable app", () => {
  it("every listed icon is a committed PNG of its stated size, opaque when a platform cuts its own shape", () => {
    for (const icon of APP_ICONS) {
      const header = pngHeader(icon.file);
      expect({ width: header.width, height: header.height }, icon.file).toEqual({ width: icon.size, height: icon.size });
      expect(header.alpha, icon.file).toBe(icon.shape === "tile");
    }
  });

  it("the manifest opens the app in its own window from icons a browser can install", () => {
    const app = manifest();
    expect(app).toMatchObject({ name: "Portfolytics", short_name: "Portfolytics", id: "/", start_url: "/", scope: "/", display: "standalone" });
    expect(app.background_color).toBe(colors.paper);
    expect(app.theme_color).toBe(colors.panel);
    // Chromium installs only with a 192 and a 512 pixel PNG; Android wants a maskable one.
    expect(app.icons).toEqual([
      { src: "/icons/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
      { src: "/icons/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
      { src: "/icons/icon-maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" }
    ]);
    // Every icon the manifest names is served from `public/` at that path.
    for (const icon of app.icons ?? []) expect(existsSync(repoFile(`public${icon.src}`)), icon.src).toBe(true);
    // Nothing else: no shortcuts, share target, or handlers that would name or receive data.
    expect(Object.keys(app).sort()).toEqual(["background_color", "display", "icons", "id", "name", "scope", "short_name", "start_url", "theme_color"]);
  });

  it("iOS gets its home-screen icon and name, and the browser's bar the header's colour", () => {
    expect(APP_ICONS.find((icon) => icon.file === "src/app/apple-icon.png")).toMatchObject({ size: 180, shape: "bleed" });
    const layout = readFileSync(repoFile("src/app/layout.tsx"), "utf8");
    expect(layout).toContain('appleWebApp: { capable: true, title: "Portfolytics", statusBarStyle: "default" }');
    expect(layout).toContain("export const viewport: Viewport = { themeColor: colors.panel };");
  });

  it("registers no service worker, so nothing a page shows is kept on the device", () => {
    // Pages are sent `private, no-store`; a service worker's cache would be a second copy of
    // decrypted figures outside that rule (docs/PRIVACY_MODEL.md "Rules for code" 2).
    const users = sourceFiles(repoFile("src")).filter((path) => readFileSync(path, "utf8").includes("serviceWorker"));
    expect(users).toEqual([]);
    // A service worker is a script served from the site's root, which here means `public/`.
    expect(readdirSync(repoFile("public")).filter((name) => !name.startsWith("."))).toEqual(["icons"]);
    expect(readdirSync(repoFile("public/icons")).every((name) => name.endsWith(".png"))).toBe(true);
  });
});
