import { randomUUID } from "node:crypto";
import { mkdir, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { credentialDirectory, optionalFile } from "./source.js";
import { protect } from "./diagnostics.js";
import { issuerSchema } from "./provider.js";

const base = "https://api.workos.com/x/one-shot-environments";
const id = z.string().regex(/^client_[a-zA-Z0-9_-]{1,128}$/);
const environment = z.object({
  clientId: id,
  apiKey: z.string().regex(/^sk_test_[a-zA-Z0-9_-]+$/),
  claimToken: z.string().min(1).max(4096).optional(),
  issuer: issuerSchema.refine((url) =>
    /^https:\/\/[a-z0-9-]+\.authkit\.app$/.test(url),
  ),
});
type Environment = z.infer<typeof environment>;
const directory = () => join(credentialDirectory(), ".workos");
function path(clientId: string) {
  if (!id.safeParse(clientId).success) throw Error("Invalid WorkOS client ID.");
  return join(directory(), clientId + ".json");
}

async function save(data: Environment) {
  const file = path(data.clientId);
  const tmp = file + "." + randomUUID();
  try {
    await writeFile(tmp, JSON.stringify(data) + "\n", {
      flag: "wx",
      mode: 0o600,
    });
    await rename(tmp, file);
  } finally {
    await rm(tmp, { force: true });
  }
}
async function load(clientId: string) {
  const text = await optionalFile(path(clientId));
  if (!text)
    throw Error("This WorkOS environment is not saved on this computer.");
  try {
    const data = environment.parse(JSON.parse(text));
    if (data.clientId !== clientId) throw Error();
    protect(data.apiKey, data.claimToken ?? "");
    return data;
  } catch {
    throw Error("Invalid local WorkOS environment record for " + clientId);
  }
}
export async function savedWorkOS() {
  const files = await readdir(directory()).catch((e: NodeJS.ErrnoException) => {
    if (e.code === "ENOENT") return [];
    throw e;
  });
  const result = [];
  for (const file of files) {
    if (!file.endsWith(".json") || !id.safeParse(file.slice(0, -5)).success)
      continue;
    const { issuer, clientId, claimToken } = await load(file.slice(0, -5));
    result.push({ issuer, clientId, claimable: !!claimToken });
  }
  return result;
}
export async function workosKey(issuer: string) {
  const match = (await savedWorkOS()).find((e) => e.issuer === issuer);
  if (match) return (await load(match.clientId)).apiKey;
}

async function post(data?: Environment, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(20000);
  try {
    return await fetch(base + (data ? "/claim-nonces" : ""), {
      method: "POST",
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      ...(data
        ? {
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              client_id: data.clientId,
              claim_token: data.claimToken,
            }),
          }
        : {}),
    });
  } catch {
    signal?.throwIfAborted();
    throw Error(
      "WorkOS did not confirm the request. Check your connection before retrying.",
    );
  }
}

export async function createWorkOS(signal?: AbortSignal) {
  await mkdir(directory(), { recursive: true, mode: 0o700 });
  const res = await post(undefined, signal);
  if (!res.ok)
    throw Error(
      "Could not provision WorkOS (HTTP " +
        res.status +
        "). Try an existing environment.",
    );
  const record = await res.json().catch(() => null);
  const parsed = environment.required().safeParse({
    clientId: record?.clientId ?? record?.client_id,
    apiKey: record?.apiKey ?? record?.api_key,
    claimToken: record?.claimToken ?? record?.claim_token,
    issuer: "https://" + (record?.authkitDomain ?? record?.authkit_domain),
  });
  if (!parsed.success)
    throw Error("WorkOS returned an invalid sandbox configuration.");
  const data = parsed.data;
  protect(data.apiKey, data.claimToken);
  await save(data);
  return { clientId: data.clientId, issuer: data.issuer };
}

// https://workos.com/auth.md. Only the short-lived nonce goes to the browser.
export async function claimWorkOS(
  clientId: string,
  visit: (url: string) => void,
  wait = () => sleep(5000),
) {
  const data = await load(clientId);
  if (!data.claimToken) return true;
  for (let i = 0; i <= 60; i++) {
    if (i) await wait();
    const res = await post(data);
    if (res.status === 409 || (i > 0 && res.status === 401)) {
      await save({ ...data, claimToken: undefined });
      return true;
    }
    if (!res.ok)
      throw Error(
        "WorkOS could not confirm the claim (HTTP " +
          res.status +
          "). Check your WorkOS dashboard.",
      );
    const nonce = (await res.json().catch(() => null))?.nonce;
    if (typeof nonce !== "string" || !nonce || nonce.length > 4096)
      throw Error("WorkOS returned an invalid claim link.");
    if (!i) {
      const url = new URL("https://dashboard.workos.com/claim");
      url.searchParams.set("nonce", nonce);
      visit(url.href);
    }
  }
  return false;
}
