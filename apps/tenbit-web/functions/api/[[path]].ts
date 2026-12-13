// Catch-all Pages Function for the whole /api/* surface. All routing lives
// in ../_lib/handler.ts (handleApiRequest) — this file only adapts the
// Pages context to that signature. Media stays redirect-only (302 to the
// HF CDN); no video bytes ever transit Cloudflare.
import { handleApiRequest } from "../_lib/handler";

export async function onRequest(context: { request: Request; env: any }) {
  const response = await handleApiRequest(context.request, context.env);
  if (response) return response;
  return new Response(JSON.stringify({ success: false, error: "Not Found" }), {
    status: 404,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-cache" },
  });
}
