// Root middleware: only the HTML shell is function-handled (hero preload +
// embedded compact catalog for LCP, same as the old Worker). Everything
// else passes straight through to Pages static assets.
import { handleDocument } from "./_lib/handler";

export async function onRequest(context: {
  request: Request;
  env: any;
  next: () => Promise<Response>;
}) {
  const url = new URL(context.request.url);
  if (url.pathname !== "/" && url.pathname !== "/index.html") {
    return context.next();
  }
  return handleDocument(context.request, context.env, () => context.next());
}
