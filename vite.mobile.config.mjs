import { defineConfig, mergeConfig } from "vite";
import { remoteRendererConfig } from "./vite.web.config.mjs";
import { mobileAccess } from "./capacitor.config.ts";
export default defineConfig((context) =>
  mergeConfig(remoteRendererConfig(context, "/remote/main.mobile.tsx", "dist-mobile"), {
    define: { __NIMI_APP_MOBILE_CONFIG__: JSON.stringify(mobileAccess) },
  })
);
