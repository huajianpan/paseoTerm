import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  base: "/",
  envDir: false,
  envPrefix: [],
  publicDir: false,
  plugins: [react()],
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    sourcemap: false,
    // esbuild 的 CSS 压缩会吞掉 @lobehub/ui StyleX 样式表的大半规则（语法警告后截断），禁用 CSS 压缩。
    cssMinify: false,
    modulePreload: { resolveDependencies: (_url, deps) => deps.filter((dep) => !dep.includes("markdown") && !dep.includes("katex") && !dep.includes("mermaid")) },
    rollupOptions: { output: { manualChunks: (id) => {
      if (id.includes("node_modules/katex")) return "katex";
      if (id.includes("node_modules/mermaid") || id.includes("@mermaid")) return "mermaid";
      if (id.includes("node_modules/shiki") || id.includes("@shikijs")) return "markdown";
      return undefined;
    } } },
  },
});
