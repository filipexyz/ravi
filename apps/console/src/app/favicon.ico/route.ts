// The Console ships no favicon, and the AuthKit proxy skips /favicon.ico (src/proxy.ts), so the
// request used to fall through to the [org] page, whose withAuth call is not covered by the
// middleware there and answered 500. Answer the browser's icon request here instead: empty, public,
// cacheable, and never through authentication. Not force-static: a prerendered 204 is stored as an
// empty byte body, and Next rebuilds it with new Response(bytes, { status: 204 }), which throws.
export function GET(): Response {
  return new Response(null, {
    status: 204,
    headers: { "Cache-Control": "public, max-age=86400, immutable" },
  });
}
