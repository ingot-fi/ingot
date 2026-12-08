import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  publicDir: "public",
  build: {
    outDir: "dist",
    emptyOutDir: true,
    sourcemap: false,
    assetsInlineLimit: 0,
    rollupOptions: {
      output: {
        entryFileNames: "assets/home/[name]-[hash].js",
        chunkFileNames: "assets/home/[name]-[hash].js",
        assetFileNames: "assets/home/[name]-[hash][extname]",
      },
    },
  },
});
