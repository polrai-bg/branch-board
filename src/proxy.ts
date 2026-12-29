// The board answers only to its own address. A site can point its own name at 127.0.0.1 (DNS rebinding), which makes its
// pages same-origin with the board and gets them past the JSON-only checks in the API routes. The Host header still
// carries that site's name. No matcher, so this covers every path.
const LOCAL_HOST = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i;

export function proxy(req: Request): Response | undefined {
  if (LOCAL_HOST.test(req.headers.get("host") ?? "")) return undefined;
  return new Response("Open the board at its 127.0.0.1 address.", { status: 403 });
}
