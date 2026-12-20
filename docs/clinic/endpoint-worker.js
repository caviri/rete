// Keep this route scoped to the static clinic. Each request uses the sending
// tab's selected week, even with multiple clinics open on the same origin.
const endpoint = new URL("sparql", self.registration.scope);
self.addEventListener("install", (event) => event.waitUntil(self.skipWaiting()));
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));
self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (url.origin === endpoint.origin && url.pathname === endpoint.pathname) {
    event.respondWith(serve(event, url));
  }
});

async function serve(event, url) {
  const { request, clientId } = event;
  const client = clientId && (await self.clients.get(clientId));
  if (!client) return new Response("Call this endpoint from the clinic tab.", { status: 409 });
  const weekly = url.searchParams.get("source") === "weekly";
  let query;
  if (request.method === "GET") query = url.searchParams.get("query");
  else if (request.method === "POST") {
    const body = await request.text();
    query = request.headers.get("content-type")?.startsWith("application/x-www-form-urlencoded")
      ? new URLSearchParams(body).get("query")
      : body;
  } else return new Response("Use GET or POST", { status: 405 });
  if (!query) return new Response("Missing SPARQL query", { status: 400 });
  const { port1, port2 } = new MessageChannel();
  try {
    const data = await new Promise((resolve) => {
      const timeout = setTimeout(() => resolve({ error: "Clinic tab did not respond" }), 10000);
      port1.onmessage = ({ data }) => {
        clearTimeout(timeout);
        resolve(data);
      };
      client.postMessage({ type: "clover-select", query, weekly }, [port2]);
    });
    if (data.error) return new Response(data.error, { status: 400 });
    return new Response(JSON.stringify(data.body), {
      headers: {
        "Content-Type": "application/sparql-results+json",
        "Cache-Control": "no-store",
        ...(weekly
          ? { "X-Clover-Weeks": JSON.stringify(data.counts) }
          : { "X-Clover-Base": data.counts[0], "X-Clover-Delta": data.counts[1] }),
      },
    });
  } finally {
    port1.close();
  }
}
