import type { MetadataRoute } from "next";
import { APP_ICONS } from "@/lib/ui/app-icons";
import { colors } from "@/lib/ui/tokens";

/**
 * The web app manifest, served at `/manifest.webmanifest`: what lets a browser install the app
 * to a home screen or dock and open it in its own window. It names nothing about a user.
 *
 * Installing changes only the window. There is no service worker and nothing is kept on the
 * device: every page still renders per request and is sent `private, no-store`
 * (docs/PRIVACY_MODEL.md "Rules for code" 2), so the installed app needs the network.
 */
export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "Portfolytics",
    short_name: "Portfolytics",
    id: "/",
    start_url: "/",
    scope: "/",
    display: "standalone",
    // The splash behind the icon while the app opens, and the colour of the window's bar:
    // the page's and the header's.
    background_color: colors.paper,
    theme_color: colors.panel,
    icons: APP_ICONS.flatMap((icon) => (icon.purpose ? [{ src: icon.url, sizes: `${icon.size}x${icon.size}`, type: "image/png", purpose: icon.purpose }] : []))
  };
}
