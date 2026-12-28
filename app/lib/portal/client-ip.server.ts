/**
 * The network address a request came from, for the limits on wrong passwords,
 * sign-ups and tracking events, and for the record of who accepted the terms.
 *
 * Anyone can send an X-Forwarded-For header, and each proxy adds the address
 * it saw to the END of whatever arrived. So the start of the list is whatever
 * the visitor typed, and it is read from the end: the last address that isn't
 * a private one (a proxy inside the host's own network) is the visitor.
 *
 * CLIENT_IP_HEADER names the header the host itself fills in with the
 * visitor's address (Fly.io: fly-client-ip, Cloudflare: cf-connecting-ip).
 * When it is set only that header is read. A host whose own public proxies
 * appear in X-Forwarded-For needs it, or every visitor would look the same.
 */
const PRIVATE = /^(?:10\.|127\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|169\.254\.|::1$|f[cd][0-9a-f]{2}:|fe80:|::ffff:(?:10|127)\.)/i;

export function clientIp(request: { headers: Headers }, env: Record<string, string | undefined> = process.env): string | null {
  const named = (env.CLIENT_IP_HEADER ?? "").trim();
  if (named) return request.headers.get(named)?.trim().slice(0, 64) || null;
  const list = (request.headers.get("x-forwarded-for") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const ip = list.reverse().find((s) => !PRIVATE.test(s)) ?? list[0] ?? request.headers.get("x-real-ip")?.trim();
  return ip ? ip.slice(0, 64) : null;
}
