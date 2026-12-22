import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const server = new McpServer({ name: "weather", version: "1.0.0" });
const location = {
  city: z.string().trim().min(2).max(120).describe("City name, e.g. Istanbul"),
  country_code: z
    .string()
    .trim()
    .regex(/^[a-z]{2}$/i)
    .optional()
    .describe("Two-letter country code to narrow the search, e.g. TR"),
};

async function get(endpoint, params) {
  const url = new URL(endpoint);
  url.search = new URLSearchParams(params).toString();
  const response = await fetch(url, {
    redirect: "error",
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw Error("Weather service unavailable");
  return response.json();
}

async function cities({ city, country_code }) {
  const { results = [] } = await get(
    "https://geocoding-api.open-meteo.com/v1/search",
    {
      name: city,
      count: 5,
      ...(country_code && { countryCode: country_code.toUpperCase() }),
    },
  );
  return results.map(
    ({ name, admin1, country, country_code, latitude, longitude }) => ({
      name,
      region: admin1,
      country,
      country_code,
      latitude,
      longitude,
    }),
  );
}

function failure(text) {
  return { isError: true, content: [{ type: "text", text }] };
}

// Each tool receives matching cities. Weather queries use the first match.
function tool(name, description, handler, extra = {}) {
  server.registerTool(
    name,
    {
      description,
      inputSchema: { ...location, ...extra },
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      try {
        const matches = await cities(args);
        if (!matches.length)
          return failure(
            "No matching city. Check the spelling or try a different country code.",
          );
        const data = await handler(matches, args);
        const text = JSON.stringify({
          ...data,
          source:
            "Weather by Open-Meteo (https://open-meteo.com/). Locations by GeoNames (https://www.geonames.org/).",
        });
        return { content: [{ type: "text", text }] };
      } catch {
        return failure(
          "Could not reach the weather service. Please try again shortly.",
        );
      }
    },
  );
}

function weather(place, options) {
  return get("https://api.open-meteo.com/v1/forecast", {
    latitude: place.latitude,
    longitude: place.longitude,
    timezone: "auto",
    ...options,
  });
}

tool(
  "search_cities",
  "Find up to five matching cities and their coordinates.",
  (matches) => ({ matches }),
);

tool(
  "get_current_weather",
  "Get the temperature, humidity, wind and precipitation for a city.",
  async ([place]) => {
    const { current, current_units, timezone } = await weather(place, {
      current:
        "temperature_2m,apparent_temperature,relative_humidity_2m,wind_speed_10m,precipitation",
    });
    if (!current?.time) throw Error("Missing current conditions");
    return { place, timezone, current, units: current_units };
  },
);

tool(
  "get_forecast",
  "Get daily highs, lows and precipitation chances starting today in the city's local time.",
  async ([place], { days = 3 }) => {
    const { daily, daily_units, timezone } = await weather(place, {
      forecast_days: days,
      daily:
        "temperature_2m_max,temperature_2m_min,precipitation_probability_max",
    });
    if (!daily?.time?.length) throw Error("Missing daily forecast");
    return { place, timezone, daily, units: daily_units };
  },
  {
    days: z
      .number()
      .int()
      .min(1)
      .max(7)
      .optional()
      .describe("Number of days including today (default 3)"),
  },
);

await server.connect(new StdioServerTransport());
