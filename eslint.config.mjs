import nextVitals from "eslint-config-next/core-web-vitals";

const config = [
  ...nextVitals,
  {
    ignores: [".next/**", "node_modules/**", "coverage/**", "prisma/migrations/**"]
  },
  {
    // Logging in src/ goes through src/lib/log.ts (docs/PRIVACY_MODEL.md, "Rules for code").
    // A warning until WP3 migrates the remaining console calls, then an error.
    files: ["src/**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}"],
    ignores: ["src/lib/log.ts"],
    rules: {
      "no-console": "warn"
    }
  }
];

export default config;
