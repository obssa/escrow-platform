import type { Config } from "@react-router/dev/config";

// Pages are rendered on the server, so they show content before scripts load and work without them (ADR 0003).
export default { ssr: true } satisfies Config;
