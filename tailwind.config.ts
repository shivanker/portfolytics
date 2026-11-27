import type { Config } from "tailwindcss";
import plugin from "tailwindcss/plugin";
import forms from "@tailwindcss/forms";
import { colors } from "./src/lib/ui/tokens";

/**
 * Breakpoints follow the analytics design's content widths (DESIGN_SPEC "Layout by available
 * width"): phone ≤640, tablet 641–899, laptop 900–1279, desktop ≥1280. Use `max-sm:` for
 * phone-only rules, `sm:` for tablet and up, `laptop:` for laptop and up, `xl:` for desktop.
 * `md`, `lg` and `2xl` keep Tailwind's default widths for the older pages.
 */
const screens = {
  sm: "641px",
  md: "768px",
  laptop: "900px",
  lg: "1024px",
  xl: "1280px",
  "2xl": "1536px",
  wide: "1550px"
};

const config: Config = {
  content: ["./src/**/*.{ts,tsx}"],
  theme: {
    screens,
    extend: {
      colors: { ...colors },
      fontFamily: {
        sans: ["Inter", "ui-sans-serif", "system-ui", "-apple-system", "BlinkMacSystemFont", '"Segoe UI"', "sans-serif"]
      },
      // [size, { lineHeight, letterSpacing, fontWeight }] from DESIGN_SPEC "Visual language".
      fontSize: {
        hero: ["clamp(45px, 4.4vw, 70px)", { lineHeight: "1.12", letterSpacing: "-0.055em", fontWeight: "540" }],
        "hero-phone": ["47px", { lineHeight: "1.15", letterSpacing: "-0.055em", fontWeight: "540" }],
        title: ["clamp(36px, 3.5vw, 48px)", { lineHeight: "1.05", letterSpacing: "-0.055em", fontWeight: "620" }],
        section: ["23px", { lineHeight: "1.2", letterSpacing: "-0.035em", fontWeight: "620" }],
        "section-phone": ["20px", { lineHeight: "1.2", letterSpacing: "-0.035em", fontWeight: "620" }],
        figure: ["clamp(22px, 2.1vw, 34px)", { lineHeight: "1.25", letterSpacing: "-0.05em", fontWeight: "600" }],
        callout: ["34px", { lineHeight: "1.25", letterSpacing: "-0.05em", fontWeight: "600" }],
        body: ["14px", { lineHeight: "1.48" }],
        compact: ["13px", { lineHeight: "1.4" }],
        legend: ["12px", { lineHeight: "1.4" }],
        axis: ["11px", { lineHeight: "1.4" }]
      },
      fontWeight: {
        heroic: "540",
        label: "570",
        strong: "620",
        heavy: "650"
      },
      borderRadius: {
        panel: "12px"
      },
      boxShadow: {
        popover: "0 7px 24px #17202a18",
        segment: "0 1px 3px #17202a16",
        readout: "0 3px 12px #17202a22"
      },
      maxWidth: {
        shell: "1536px"
      }
    }
  },
  plugins: [
    forms,
    // Every colour token as a CSS custom property, for SVG paints: fill="var(--cat-1)".
    plugin(({ addBase }) => {
      addBase({
        ":root": Object.fromEntries(Object.entries(colors).map(([name, value]) => [`--${name}`, value]))
      });
    })
  ]
};

export default config;
