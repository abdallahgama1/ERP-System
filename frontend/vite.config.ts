import { defineConfig } from "vite";
import react from "@vitejs/plugin-react-swc";
import { VitePWA } from "vite-plugin-pwa";
import path from "path";

export default defineConfig({
  server: {
    host: "::",
    port: 8080,
    proxy: {
      "/api": {
        target: process.env.VITE_API_PROXY_TARGET ?? "http://127.0.0.1:3001",
        changeOrigin: true,
      },
    },
  },
  plugins: [
    react(),
    VitePWA({
      registerType: "autoUpdate",
      manifest: false,
      workbox: {
        globPatterns: ["**/*.{js,css,html,svg,png,ico,woff2}"],
        maximumFileSizeToCacheInBytes: 3 * 1024 * 1024,
        navigateFallback: "/index.html",
        navigateFallbackDenylist: [/^\/api\//],
        runtimeCaching: [
          {
            urlPattern: /^\/api\/(auth|events|pos\/checkout|pos\/sync|pos\/terminal)/,
            handler: "NetworkOnly",
          },
        ],
      },
    }),
  ],
  resolve: {
    alias: [
      { find: "@", replacement: path.resolve(__dirname, "./src") },
      { find: "@erp/shared/constants", replacement: path.resolve(__dirname, "../packages/shared/src/constants.ts") },
      { find: "@erp/shared/permissions", replacement: path.resolve(__dirname, "../packages/shared/src/permissions.ts") },
      { find: "@erp/shared", replacement: path.resolve(__dirname, "../packages/shared/src/index.ts") },
    ],
  },
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes("node_modules")) return undefined;
          if (
            id.includes("/node_modules/react/") ||
            id.includes("/node_modules/react-dom/") ||
            id.includes("/node_modules/react-router/") ||
            id.includes("/node_modules/react-router-dom/") ||
            id.includes("/node_modules/scheduler/")
          ) {
            return "vendor-react";
          }
          if (id.includes("/node_modules/@tanstack/react-query")) {
            return "vendor-query";
          }
          if (id.includes("/node_modules/lucide-react/")) {
            return "vendor-icons";
          }
          if (
            id.includes("/node_modules/@radix-ui/react-dialog") ||
            id.includes("/node_modules/@radix-ui/react-select") ||
            id.includes("/node_modules/@radix-ui/react-dropdown-menu") ||
            id.includes("/node_modules/@radix-ui/react-popover") ||
            id.includes("/node_modules/@radix-ui/react-tabs") ||
            id.includes("/node_modules/@radix-ui/react-scroll-area") ||
            id.includes("/node_modules/@radix-ui/react-alert-dialog")
          ) {
            return "vendor-radix-overlays";
          }
          return undefined;
        },
      },
    },
  },
});
