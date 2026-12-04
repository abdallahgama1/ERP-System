import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react-swc";
import { VitePWA } from "vite-plugin-pwa";
import path from "path";

const HEAVY_LAZY_CHUNK_RE = /xlsx|jspdf|html2canvas|zxing|sentry/i;

const ROUTE_FACADE_SUFFIXES: Array<[string, string]> = [
  ["/", "/src/pages/Dashboard.tsx"],
  ["/sales/invoices", "/src/pages/sales/Invoices.tsx"],
  ["/products", "/src/pages/Products.tsx"],
  ["/purchases/vendors", "/src/pages/purchases/Vendors.tsx"],
  ["/accounting/journal-entries", "/src/pages/accounting/JournalEntries.tsx"],
  ["/expenses", "/src/pages/expenses/Expenses.tsx"],
  ["/pos", "/src/pages/pos/PosRegister.tsx"],
];

/**
 * Emits a tiny same-origin `/assets/route-preload.js` bootstrap script injected in
 * `<head>` so direct logged-in route loads start fetching their lazy `AppLayout`
 * and route chunks immediately in parallel with `index.js`, while `/login`,
 * `/signup`, and `/reset-password` pay zero extra shell bytes.
 */
function routePreloadPlugin(): Plugin {
  return {
    name: "erp-route-preload",
    apply: "build",
    enforce: "post",
    generateBundle(_, bundle) {
      const chunkByFile = new Map<
        string,
        { fileName: string; facadeModuleId: string | null; imports: string[]; isEntry: boolean }
      >();
      for (const [fileName, output] of Object.entries(bundle)) {
        if (output.type === "chunk") {
          chunkByFile.set(fileName, {
            fileName,
            facadeModuleId: output.facadeModuleId?.replace(/\\/g, "/") ?? null,
            imports: output.imports,
            isEntry: output.isEntry,
          });
        }
      }

      const entryStaticSet = new Set<string>();
      for (const chunk of chunkByFile.values()) {
        if (!chunk.isEntry) continue;
        const queue = [chunk.fileName];
        while (queue.length > 0) {
          const cur = queue.shift()!;
          if (entryStaticSet.has(cur)) continue;
          entryStaticSet.add(cur);
          const meta = chunkByFile.get(cur);
          if (meta) queue.push(...meta.imports);
        }
      }

      const collectDeps = (rootFile: string, alreadyPreloaded?: Set<string>): string[] => {
        const result: string[] = [];
        const visited = new Set<string>();
        const queue = [rootFile];
        while (queue.length > 0) {
          const cur = queue.shift()!;
          if (
            visited.has(cur) ||
            entryStaticSet.has(cur) ||
            alreadyPreloaded?.has(cur) ||
            HEAVY_LAZY_CHUNK_RE.test(cur)
          ) {
            continue;
          }
          visited.add(cur);
          result.push(cur);
          const meta = chunkByFile.get(cur);
          if (meta) queue.push(...meta.imports);
        }
        return result;
      };

      const findChunkByFacadeSuffix = (suffix: string): string | null => {
        for (const chunk of chunkByFile.values()) {
          if (chunk.facadeModuleId?.endsWith(suffix)) {
            return chunk.fileName;
          }
        }
        return null;
      };

      const shellRoot = findChunkByFacadeSuffix("/src/components/layout/AppLayout.tsx");
      const shellDeps = shellRoot ? collectDeps(shellRoot) : [];
      const shellSet = new Set(shellDeps);

      const routeDeps: Record<string, string[]> = {};
      for (const [routePath, facadeSuffix] of ROUTE_FACADE_SUFFIXES) {
        const root = findChunkByFacadeSuffix(facadeSuffix);
        if (root) {
          routeDeps[routePath] = collectDeps(root, routePath === "/pos" ? undefined : shellSet);
        }
      }

      const source = `(function(){var p=location.pathname;if(p==="/login"||p==="/signup"||p==="/reset-password")return;var S=${JSON.stringify(
        shellDeps
      )},R=${JSON.stringify(
        routeDeps
      )};var list=(p==="/pos"||p.indexOf("/pos/")===0)?(R["/pos"]||[]):S.concat(R[p]||[]);var seen={};for(var i=0;i<list.length;i++){var h=list[i];if(seen[h])continue;seen[h]=1;var l=document.createElement("link");l.rel="modulepreload";l.crossOrigin="";l.href="/"+h;document.head.appendChild(l);}})();`;

      this.emitFile({
        type: "asset",
        fileName: "assets/route-preload.js",
        source,
      });
    },
    transformIndexHtml(html) {
      const tag = '<script src="/assets/route-preload.js"></script>';
      if (html.includes(tag)) return html;
      return html.replace("</head>", `  ${tag}\n  </head>`);
    },
  };
}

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
    routePreloadPlugin(),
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
          const normId = id.replace(/\\/g, "/");
          if (!normId.includes("/node_modules/")) return undefined;
          if (
            normId.includes("/node_modules/react/") ||
            normId.includes("/node_modules/react-dom/") ||
            normId.includes("/node_modules/react-router/") ||
            normId.includes("/node_modules/react-router-dom/") ||
            normId.includes("/node_modules/scheduler/")
          ) {
            return "vendor-react";
          }
          if (normId.includes("/node_modules/@tanstack/react-query")) {
            return "vendor-query";
          }
          if (normId.includes("/node_modules/lucide-react/")) {
            return "vendor-icons";
          }
          if (
            normId.includes("/node_modules/@radix-ui/react-dialog") ||
            normId.includes("/node_modules/@radix-ui/react-select") ||
            normId.includes("/node_modules/@radix-ui/react-dropdown-menu") ||
            normId.includes("/node_modules/@radix-ui/react-popover") ||
            normId.includes("/node_modules/@radix-ui/react-tabs") ||
            normId.includes("/node_modules/@radix-ui/react-scroll-area") ||
            normId.includes("/node_modules/@radix-ui/react-alert-dialog") ||
            normId.includes("/node_modules/@radix-ui/react-tooltip") ||
            normId.includes("/node_modules/@radix-ui/react-toast")
          ) {
            return "vendor-radix-overlays";
          }
          return undefined;
        },
      },
    },
  },
});
