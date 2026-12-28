import { handleApiRequest, securityHeaders } from "./app.mjs";
import { handleMcpRoute, isMcpPath } from "./mcp.mjs";

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const pathname = url.pathname;

    if (isMcpPath(pathname)) {
      return handleMcpRoute(request, env, ctx);
    }

    if (pathname.startsWith("/api/") || pathname === "/admin/api" || pathname.startsWith("/admin/api/")) {
      try {
        const apiResponse = await handleApiRequest(request, env);
        if (apiResponse) return apiResponse;
      } catch (error) {
        console.error("API error:", error?.message || error);
        return new Response(JSON.stringify({ error: "Interner Serverfehler." }), {
          status: 500,
          headers: securityHeaders({
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
          }),
        });
      }
    }

    const assetResponse = await env.ASSETS.fetch(request);
    const headers = new Headers(assetResponse.headers);
    const sec = securityHeaders();
    for (const [key, value] of Object.entries(sec)) {
      headers.set(key, value);
    }
    const contentType = headers.get("content-type") || "";
    if (contentType.includes("text/html")) {
      headers.set("Cache-Control", "no-cache");
    }
    return new Response(assetResponse.body, {
      status: assetResponse.status,
      statusText: assetResponse.statusText,
      headers,
    });
  },
};
