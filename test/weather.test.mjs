import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

test("a real stdio client can discover and call all three weather tools offline", async (t) => {
  const client = new Client({ name: "weather-test", version: "1.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [
      "--import",
      new URL("./fixtures/weather.mjs", import.meta.url).href,
      fileURLToPath(new URL("../examples/weather/server.js", import.meta.url)),
    ],
  });
  t.after(() => client.close());
  await client.connect(transport);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), [
    "get_current_weather",
    "get_forecast",
    "search_cities",
  ]);
  const call = (name, args = {}) =>
    client.callTool({
      name,
      arguments: { city: "Istanbul", country_code: "tr", ...args },
    });
  async function data(name, args) {
    const result = await call(name, args);
    assert.ok(!result.isError, result.content[0].text);
    const value = JSON.parse(result.content[0].text);
    assert.match(value.source, /Open-Meteo.*GeoNames/);
    return value;
  }
  assert.equal((await data("search_cities")).matches[0].country_code, "TR");
  assert.equal((await data("get_current_weather")).current.temperature_2m, 14);
  assert.equal((await data("get_forecast", { days: 2 })).daily.time.length, 2);
  assert.equal((await data("get_forecast")).daily.time.length, 3);
  assert.equal((await call("get_forecast", { days: 8 })).isError, true);
  const missing = await call("get_current_weather", { city: "Unknown" });
  assert.equal(missing.isError, true);
  assert.match(missing.content[0].text, /No matching city/);
  const outage = await call("search_cities", { city: "Unavailable" });
  assert.equal(outage.isError, true);
  assert.doesNotMatch(outage.content[0].text, /provider details/);
});
