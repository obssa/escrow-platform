import type { Config } from "@react-router/dev/config";

// SPA=1 builds the single-page version, as the Telegram Mini App would use.
export default { ssr: process.env["SPA"] !== "1" } satisfies Config;
