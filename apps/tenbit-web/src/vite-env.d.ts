/// <reference types="vite/client" />

// Set at build time for static-host trials, e.g.
//   VITE_API_BASE=https://tenbit-web.pages.dev npm run build:static
// Unset (the VPS and Cloudflare Pages builds) the app calls same-origin /api.
interface ImportMetaEnv {
  readonly VITE_API_BASE?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
