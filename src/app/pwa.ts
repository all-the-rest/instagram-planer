import { readFileSync } from "node:fs";

/**
 * Installable web-app shell (#70): a manifest for the existing UI and one
 * small icon. There is deliberately no service worker - a network-only worker
 * would add lifecycle/update complexity without any offline value, and every
 * cache on the device risks keeping private API responses or media around
 * after logout. The app stays fully network-bound.
 */
export const WEB_MANIFEST = {
  name: "Instagram-Planer",
  short_name: "Planer",
  description: "Lokaler Instagram-Planer: Entwürfe, Prüfung, Freigabe und Veröffentlichung",
  lang: "de",
  start_url: "/",
  scope: "/",
  display: "standalone",
  background_color: "#faf7f2",
  theme_color: "#0f5563",
  icons: [
    { src: "/icon.svg", sizes: "any", type: "image/svg+xml", purpose: "any" },
  ],
} as const;

/** Static icon served at /icon.svg; kept as a file next to this module. */
export const APP_ICON_SVG = readFileSync(new URL("./icon.svg", import.meta.url), "utf8");

/**
 * 180x180 PNG for iOS home-screen installs: iOS ignores an SVG manifest icon
 * (#78). Same shapes as the SVG, drawn without transparency because iOS fills
 * transparent corners black.
 */
export const APPLE_TOUCH_ICON_PNG = readFileSync(new URL("./apple-touch-icon.png", import.meta.url));
