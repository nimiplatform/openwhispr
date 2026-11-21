import path from "node:path";
import { defineConfig, loadEnv, mergeConfig } from "vite";
import { nimiWebViteConfig } from "@nimiplatform/app-tools/web";
import baseConfig from "./src/vite.config.mjs";

const root = import.meta.dirname;
export const remoteRendererConfig = (
  context,
  entry = "/remote/main.web.tsx",
  output = "dist-web"
) =>
  mergeConfig(baseConfig(context), {
    root: path.join(root, "src"),
    cacheDir: path.join(root, ".nimi/local/" + output),
    plugins: [
      {
        name: "openwhispr-remote-auth",
        enforce: "pre",
        resolveId(source, importer) {
          if (!importer || (!source.startsWith(".") && !path.isAbsolute(source))) return;
          const resolved = path
            .resolve(path.dirname(importer.split("?")[0]), source)
            .replace(/\.[jt]sx?$/, "");
          if (resolved === path.join(root, "src/hooks/useAuth"))
            return path.join(root, "src/remote/useRemoteAuth.ts");
        },
      },
      {
        name: "openwhispr-remote-entry",
        transformIndexHtml: {
          order: "pre",
          handler: (html) =>
            html
              .replace('<html lang="en">', '<html lang="en" data-openwhispr-workspace>')
              .replace("img-src 'self' data:", "img-src 'self' blob: data:")
              .replace('src="/main.jsx"', `src="${entry}"`)
              .replace("initial-scale=1.0", "initial-scale=1.0, viewport-fit=cover"),
        },
      },
    ],
    build: {
      outDir: path.join(root, output),
      emptyOutDir: true,
      rollupOptions: {
        input: {
          index: path.join(root, "src/index.html"),
        },
      },
    },
  });
export default defineConfig((context) =>
  mergeConfig(
    remoteRendererConfig(context),
    nimiWebViteConfig({
      root,
      env: { ...loadEnv(context.mode, root, ""), ...process.env },
      serve: context.command === "serve",
      release: context.mode === "web-release",
    })
  )
);
