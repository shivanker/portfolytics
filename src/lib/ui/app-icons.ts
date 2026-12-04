/**
 * The icons of the installable app (`src/app/manifest.ts`), all drawn from the brand mark in
 * `src/app/icon.svg` by `scripts/make-app-icons.ts`. A browser installs the app from PNG icons
 * of 192 and 512 pixels; the favicon stays the SVG.
 *
 * - `tile`: the favicon as it is, a rounded tile on a transparent square.
 * - `bleed`: the tile's colour to every edge, for a platform that cuts its own shape out of the
 *   icon. `markScale` shrinks the mark about the centre: Android keeps only a central circle of
 *   80% of a maskable icon's width, and the mark at 0.8 lies well inside it.
 *
 * Client-safe: no imports.
 */
export type AppIconShape = "tile" | "bleed";

export type AppIcon = {
  /** Where the file is in the repository. */
  file: string;
  /** Where the browser fetches it. */
  url: string;
  /** Width and height in pixels. */
  size: number;
  shape: AppIconShape;
  markScale: number;
  /** The manifest's `purpose`; absent for an icon the manifest does not list. */
  purpose?: "any" | "maskable";
};

export const APP_ICONS: readonly AppIcon[] = [
  { file: "public/icons/icon-192.png", url: "/icons/icon-192.png", size: 192, shape: "tile", markScale: 1, purpose: "any" },
  { file: "public/icons/icon-512.png", url: "/icons/icon-512.png", size: 512, shape: "tile", markScale: 1, purpose: "any" },
  { file: "public/icons/icon-maskable-512.png", url: "/icons/icon-maskable-512.png", size: 512, shape: "bleed", markScale: 0.8, purpose: "maskable" },
  // The App Router's `apple-icon` convention: the home-screen icon on iOS, which rounds the
  // corners itself and paints transparency black, so this one is opaque to every edge.
  { file: "src/app/apple-icon.png", url: "/apple-icon.png", size: 180, shape: "bleed", markScale: 1 }
];
