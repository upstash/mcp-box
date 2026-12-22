# Weather MCP

This sample provides three tools to an MCP client over stdio. MCP Box installs the dependencies and exposes the server over HTTPS.

## Try it

1. Open the dashboard, choose **Copy agent prompt** and paste it into your coding agent to connect.
2. Ask “Will I need an umbrella in Istanbul tomorrow?” The client can use `get_forecast` for the answer.
3. Try `search_cities` for a place with several matches, then use `get_current_weather` with a two-letter country code. Weather queries use the first matching city.

To change the sample, edit `server.js` and run `npx @upstash/mcp-box` again in this folder. To use it directly from a local stdio client, run `npm install` here and configure the client to launch `node` with the absolute path to `server.js`.

## Data

City names and optional country codes go to [Open-Meteo geocoding](https://open-meteo.com/en/docs/geocoding-api), which uses [GeoNames](https://www.geonames.org/). Weather tools send the selected coordinates to [Open-Meteo](https://open-meteo.com/en/docs). Credit the providers when sharing results.

This demo uses the [free non-commercial API](https://open-meteo.com/en/pricing). No weather key is needed. Box and Redis usage can incur charges.
