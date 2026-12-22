import { Box, BoxError, type BoxConfig, type BoxData } from "@upstash/box";
import { setTimeout as delay } from "node:timers/promises";
import { accessToken, upstashAuth } from "./login.js";

// The SDK's static methods only send X-Box-Api-Key. Use the Box REST API
// for OAuth bootstrap, then give the SDK instance its supported headers.
const baseUrl = "https://us-east-1.box.upstash.com";
const authorized = (token: string) => ({ Authorization: "Bearer " + token });
async function request<T>(suffix: string, body?: object) {
  let token = await accessToken();
  const run = () =>
    fetch(baseUrl + "/v2/box" + suffix, {
      method: body ? "POST" : "GET",
      redirect: "error",
      signal: AbortSignal.timeout(45000),
      headers: {
        ...authorized(token),
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  let response = await run();
  if (response.status === 401) {
    await response.body?.cancel();
    token = await accessToken(token);
    response = await run();
  }
  if (!response.ok) {
    await response.body?.cancel();
    if (response.status === 403)
      throw Error(
        "Box access denied. Check your team and write permissions with npx @upstash/mcp-box whoami.",
      );
    throw new BoxError(
      `Box request failed (HTTP ${response.status}). Check npx @upstash/mcp-box whoami.`,
      response.status,
    );
  }
  return (await response.json()) as T;
}
// Expose only the SDK operations the CLI uses. A long build or a rollback
// can span several access tokens. Never replay a timeout or a server error.
export type BoxHandle = Pick<
  Box,
  | "id"
  | "getStatus"
  | "getInitCommand"
  | "setInitCommand"
  | "getPublicURL"
  | "listPublicURLs"
  | "pause"
  | "resume"
  | "delete"
> & {
  exec: Pick<Box["exec"], "command" | "session">;
  files: Pick<Box["files"], "read" | "write" | "upload" | "remove">;
};
function handle(data: BoxData): BoxHandle {
  const client = (token: string) =>
    new Box(data, {
      baseUrl,
      headers: authorized(token),
      timeout: 600000,
      debug: false,
    });
  async function run<T>(operation: (box: Box) => Promise<T>) {
    const token = await accessToken();
    try {
      return await operation(client(token));
    } catch (error) {
      if (!(error instanceof BoxError) || error.statusCode !== 401) throw error;
      return operation(client(await accessToken(token)));
    }
  }
  return {
    id: data.id,
    getStatus: () => run((b) => b.getStatus()),
    getInitCommand: () => run((b) => b.getInitCommand()),
    setInitCommand: (command) => run((b) => b.setInitCommand(command)),
    getPublicURL: (...args) => run((b) => b.getPublicURL(...args)),
    listPublicURLs: () => run((b) => b.listPublicURLs()),
    pause: () => run((b) => b.pause()),
    resume: () => run((b) => b.resume()),
    delete: () => run((b) => b.delete()),
    exec: {
      command: (command) => run((b) => b.exec.command(command)),
      session: (options) => run((b) => b.exec.session(options)),
    },
    files: {
      read: (...args) => run((b) => b.files.read(...args)),
      write: (options) => run((b) => b.files.write(options)),
      upload: (files) => run((b) => b.files.upload(files)),
      remove: (...args) => run((b) => b.files.remove(...args)),
    },
  };
}
export async function listBoxes(label: string, auth = upstashAuth()) {
  if (auth === "box-api-key") return Box.list({ label });
  return request<BoxData[]>("?label=" + encodeURIComponent(label));
}
export async function getBox(id: string, auth = upstashAuth()) {
  if (auth === "box-api-key") return Box.get(id);
  const data = await request<BoxData>("/" + encodeURIComponent(id));
  return handle(data);
}
// Only an explicit "gone" response is evidence that a replacement is safe.
// A filtered list can omit a live Box whose name or labels changed.
export async function isDeleted(
  id: string,
  auth: ReturnType<typeof upstashAuth>,
) {
  try {
    const box = await getBox(id, auth);
    return (await box.getStatus()).status === "deleted";
  } catch (error) {
    if (error instanceof BoxError && error.statusCode === 404) return true;
    throw error;
  }
}
export async function requireDeleted(
  id: string,
  auth: ReturnType<typeof upstashAuth>,
) {
  if (await isDeleted(id, auth)) return;
  throw Error(
    "The original Box still exists. Use npx @upstash/mcp-box redeploy to update it in place.",
  );
}
type CreateOptions = Pick<
  BoxConfig,
  | "name"
  | "size"
  | "keepAlive"
  | "browser"
  | "runtime"
  | "labels"
  | "timeout"
  | "attachHeaders"
>;
export async function createBox(
  options: CreateOptions,
  signal?: AbortSignal,
  auth = upstashAuth(),
) {
  if (auth === "box-api-key") return Box.create(options);
  const { name, labels, runtime, size, browser, keepAlive, attachHeaders } =
    options;
  let data = await request<BoxData>("", {
    name,
    labels,
    runtime,
    size,
    browser,
    keep_alive: keepAlive,
    attach_headers: attachHeaders,
  });
  const deadline = Date.now() + 300000;
  while (data.status === "creating") {
    if (Date.now() >= deadline) throw Error("Box creation timed out");
    await delay(1000, undefined, { signal });
    data = await request<BoxData>("/" + encodeURIComponent(data.id));
  }
  if (data.status === "error") throw Error("Box creation failed");
  return handle(data);
}
