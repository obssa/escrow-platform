import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import viteReact from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// SPA=1 builds the single-page version, as the Telegram Mini App would use.
const spa = process.env["SPA"] === "1";

export default defineConfig({
  plugins: [tanstackStart(spa ? { spa: { enabled: true } } : {}), viteReact()],
});
