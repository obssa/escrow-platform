import { reactRouter } from "@react-router/dev/vite";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [reactRouter()],
  // The design tokens live with the prototype (docs/05, section 2), and the shared styles with the web app.
  server: { fs: { allow: ["../.."] } },
});
