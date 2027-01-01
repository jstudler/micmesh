/// <reference types="vite/client" />

// Dev-only: HTTPS LAN origins of the dev server, used for join links when the
// host page is opened on localhost.
declare const __LAN_ORIGINS__: string[];
declare const __BUILD__: { commit: string; time: string };
