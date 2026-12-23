// Exercise the real CLI dispatch in subprocesses with isolated home directories.
// No call may reach a product API, the browser or a live deployment.
import { ui } from "../../dist/prompts.js";

for (const stream of [process.stdin, process.stdout]) {
  Object.defineProperty(stream, "isTTY", { value: true });
}
ui.isCancel = (value) => typeof value === "symbol";
ui.select = async ({ message, options }) => {
  console.log("Wizard choice", message, options[0].label);
  return Symbol("cancel");
};
ui.text = ui.confirm = async () => {
  throw Error("Unexpected terminal prompt");
};

globalThis.fetch = async (url) => {
  if (url === "https://clerk.upstash.com/oauth/register")
    throw Error("Fixture reached Upstash OAuth registration");
  if (
    String(url).endsWith("/v2/account/oauth/token-info") ||
    String(url).includes("/v2/box?label=")
  ) {
    // Simulate a locally unexpired but revoked OAuth session.
    return new Response(null, { status: 401 });
  }
  if (url === "https://clerk.upstash.com/oauth/token")
    return Response.json({ error: "invalid_client" }, { status: 400 });
  throw Error("Unexpected network request");
};
