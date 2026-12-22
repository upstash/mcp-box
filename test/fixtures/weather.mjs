// Exercise the template's MCP transport and request construction without external calls.
import assert from "node:assert/strict";
globalThis.fetch = async (url) => {
  const params = url.searchParams;
  if (url.hostname === "geocoding-api.open-meteo.com") {
    assert.equal(url.pathname, "/v1/search");
    assert.equal(params.get("countryCode"), "TR");
    if (params.get("name") === "Unknown") return Response.json({});
    if (params.get("name") === "Unavailable")
      return new Response("provider details", { status: 503 });
    return Response.json({
      results: [
        { name: "Istanbul", country_code: "TR", latitude: 41, longitude: 29 },
      ],
    });
  }
  assert.equal(
    url.origin + url.pathname,
    "https://api.open-meteo.com/v1/forecast",
  );
  assert.equal(params.get("latitude"), "41");
  assert.equal(params.get("longitude"), "29");
  assert.equal(params.get("timezone"), "auto");
  if (params.has("current"))
    return Response.json({
      current: { temperature_2m: 14, time: "2026-04-02T12:00" },
    });
  assert.match(params.get("daily"), /precipitation_probability_max/);
  const days = Number(params.get("forecast_days"));
  return Response.json({
    daily: { time: ["2026-04-02", "2026-04-03", "2026-04-04"].slice(0, days) },
  });
};
