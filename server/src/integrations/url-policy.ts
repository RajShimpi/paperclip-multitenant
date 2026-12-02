/**
 * Base URLs that admins enter for external services. HTTPS only, unless
 * `PAPERCLIP_INTEGRATIONS_ALLOW_HTTP=true` (local test servers). No credentials in the
 * URL, no query or fragment: the API key travels in a header, never in a URL.
 */
export function normalizeServiceBaseUrl(raw: string, env: NodeJS.ProcessEnv = process.env): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error("Enter a full URL, for example https://api.plane.so");
  }
  const allowHttp = env.PAPERCLIP_INTEGRATIONS_ALLOW_HTTP === "true";
  if (url.protocol !== "https:" && !(allowHttp && url.protocol === "http:")) throw new Error("The URL must use https");
  if (url.username || url.password) throw new Error("The URL must not contain a user name or password");
  if (url.search || url.hash) throw new Error("The URL must not contain a query or fragment");
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}
