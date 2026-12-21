import { command, clerkLogin, ClerkLoginRequired } from "./provider-cli.js";
import { workosKey } from "./workos.js";
import { z } from "zod";
import { protect } from "./diagnostics.js";
import { issuerSchema, type Provider } from "./provider.js";

export interface RegistrationOptions {
  register?: boolean;
  clerkApp?: string;
  clerkInstance?: string;
  allowClerkSettings?: boolean;
  workosKey?: string;
}

type Outcome = "registered" | "already-registered";
type Register = (url: string) => Promise<Outcome>;

const workosOrigin = "https://api.workos.com";
const resourcePath = "/user_management/authkit_oauth_resources";

export function validateRegistration(
  oauth: Provider | undefined,
  opts: RegistrationOptions,
) {
  if (opts.register && !oauth)
    throw Error("--register requires --oauth clerk or --oauth workos");
  if (
    opts.clerkApp !== undefined ||
    opts.clerkInstance !== undefined ||
    opts.allowClerkSettings
  ) {
    if (!opts.register || oauth?.provider !== "clerk")
      throw Error("Clerk settings require --oauth clerk and --register.");
    if (
      opts.clerkApp !== undefined &&
      !/^app_[a-zA-Z0-9_-]+$/.test(opts.clerkApp)
    )
      throw Error("Expected a Clerk application ID with --clerk-app.");
    if (
      opts.clerkInstance !== undefined &&
      !/^(dev|prod|ins_[a-zA-Z0-9_-]+)$/.test(opts.clerkInstance)
    )
      throw Error("Use --clerk-instance dev, prod or a Clerk instance ID.");
  }
}

const target = z.object({
  application_id: z.string().regex(/^app_[\w-]+$/),
  instance_id: z.string().regex(/^ins_[\w-]+$/),
  resource_url: z.string(),
  authorization_server: z.object({
    issuer: issuerSchema,
    audience: z.string(),
  }),
});
const configured = target.extend({
  dry_run: z.boolean(),
  configuration: z.object({
    status: z.enum(["created", "marked", "unchanged"]),
    enabled_settings: z.array(z.string()),
    blockers: z.array(z.unknown()),
  }),
});

const application = z.object({
  application_id: target.shape.application_id,
  name: z.string().nullish(),
  instances: z.array(
    z.object({
      instance_id: target.shape.instance_id,
      environment_type: z.string(),
    }),
  ),
});
export async function clerkApps(onLogin: () => void) {
  const list = async () => {
    const data = z
      .array(application)
      .safeParse(await command("clerk", ["apps", "list"]));
    if (!data.success)
      throw Error(
        "Unexpected Clerk application list. Check the Clerk CLI version.",
      );
    return data.data;
  };
  try {
    return await list();
  } catch (error) {
    if (!(error instanceof ClerkLoginRequired)) throw error;
    onLogin();
    await clerkLogin();
    return list();
  }
}

export async function createClerkApp(name: string, signal?: AbortSignal) {
  if (!/^[a-z0-9][a-z0-9-]{0,47}$/.test(name))
    throw Error("Invalid Clerk application name.");
  // A failed create can mean the subsequent read failed. Never replay a write.
  try {
    const result = application.parse(
      await command("clerk", ["apps", "create", name], signal),
    );
    const dev = result.instances.find(
      (i) => i.environment_type === "development",
    );
    if (!dev) throw Error();
    return { clerkApp: result.application_id, clerkInstance: dev.instance_id };
  } catch {
    throw Error(
      "Clerk could not confirm creation of " +
        name +
        ". Check your application list before retrying. Select the existing app if it was created.",
    );
  }
}

function clerkCommands(
  issuer: string | undefined,
  opts: RegistrationOptions,
  signal?: AbortSignal,
  cwd?: string,
) {
  const args = [
    ...(opts.clerkApp ? ["--app", opts.clerkApp] : []),
    ...(opts.clerkInstance ? ["--instance", opts.clerkInstance] : []),
  ];
  const invoke = (action: string, url: string, flags: string[]) =>
    command(
      "clerk",
      ["agents", "mcp", action, url, ...flags],
      signal,
      opts.clerkApp ? undefined : (cwd ?? process.cwd()),
    );
  async function configure(url: string, flags: string[], preview: boolean) {
    const parsed = configured.safeParse(
      await invoke("configure", url, [
        ...flags,
        preview ? "--dry-run" : "--yes",
      ]),
    );
    if (!parsed.success || parsed.data.dry_run !== preview)
      throw Error(
        "Unexpected Clerk configuration response. Update the Clerk CLI and retry.",
      );
    const d = parsed.data;
    if (
      (issuer && d.authorization_server.issuer !== issuer) ||
      d.resource_url !== url ||
      d.authorization_server.audience !== url
    )
      throw Error(
        "Clerk issuer or audience mismatch. Check --issuer, --clerk-app and --clerk-instance.",
      );
    if (d.configuration.blockers.length)
      throw Error(
        "Clerk reports blocked MCP logins. Check audience claims and client registration settings in Clerk.",
      );
    if (d.configuration.enabled_settings.length && !opts.allowClerkSettings)
      throw Error(
        "Clerk would enable audience claims or client ID metadata for the entire instance. Review these settings, then add --allow-clerk-settings or enable them in Clerk.",
      );
    return d;
  }
  async function preview() {
    // A probe with a reserved name validates the local session and settings
    // before provisioning. The real, generated URL is checked again before writing.
    const selected = await configure("https://mcp-box.invalid/mcp", args, true);
    if (
      (opts.clerkApp && selected.application_id !== opts.clerkApp) ||
      (opts.clerkInstance?.startsWith("ins_") &&
        selected.instance_id !== opts.clerkInstance)
    )
      throw Error(
        "Clerk selected a different application or instance than requested.",
      );
    return selected;
  }
  return { preview, invoke, configure };
}

export async function clerkInstance(
  opts: RegistrationOptions,
  signal?: AbortSignal,
) {
  const selected = await clerkCommands(
    undefined,
    { ...opts, allowClerkSettings: true },
    signal,
  ).preview();
  return {
    issuer: selected.authorization_server.issuer,
    requiresSettings: selected.configuration.enabled_settings.length > 0,
  };
}

async function clerkRegistration(
  config: Provider,
  opts: RegistrationOptions,
  signal?: AbortSignal,
  cwd?: string,
): Promise<Register> {
  const {
    preview: probe,
    configure,
    invoke,
  } = clerkCommands(config.issuer, opts, signal, cwd);
  const selected = await probe();
  const pinned = [
    "--app",
    selected.application_id,
    "--instance",
    selected.instance_id,
  ];
  function matches(d: z.infer<typeof target>) {
    return (
      d.application_id === selected.application_id &&
      d.instance_id === selected.instance_id
    );
  }
  return async (url) => {
    const preview = await configure(url, pinned, true);
    if (!matches(preview))
      throw Error("Clerk changed the target instance. Registration stopped.");
    const status = preview.configuration.status;
    if (status !== "unchanged") {
      const saved = await configure(url, pinned, false);
      if (!matches(saved))
        throw Error(
          "Clerk returned a different target instance. Check the registration.",
        );
    }
    const checked = target
      .extend({ passed: z.literal(true) })
      .safeParse(await invoke("check", url, pinned));
    if (
      !checked.success ||
      !matches(checked.data) ||
      checked.data.resource_url !== url ||
      checked.data.authorization_server.issuer !== config.issuer ||
      checked.data.authorization_server.audience !== url
    )
      throw Error(
        "Clerk could not verify this endpoint. Check the instance and public MCP metadata.",
      );
    return status === "unchanged" ? "already-registered" : "registered";
  };
}

const workosPage = z.object({
  data: z.array(z.object({ uri: z.string() })),
  list_metadata: z.object({ after: z.string().nullable() }),
});

async function workosRegistration(
  opts: RegistrationOptions,
  signal?: AbortSignal,
): Promise<Register> {
  const key = opts.workosKey ?? process.env.WORKOS_API_KEY;
  if (key) protect(key);
  async function request(path: string, uri?: string): Promise<unknown> {
    const body = uri === undefined ? undefined : JSON.stringify({ uri });
    if (!key)
      return command(
        "workos",
        [
          "api",
          path,
          ...(body ? ["--method", "POST", "--data", body, "--yes"] : []),
        ],
        signal,
      );
    const timeout = AbortSignal.timeout(15000);
    const response = await fetch(workosOrigin + path, {
      method: body ? "POST" : "GET",
      body,
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers: {
        Authorization: "Bearer " + key,
        Accept: "application/json",
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
    }).catch(() => {
      throw Error(
        "Could not reach the WorkOS API. Check connectivity and retry.",
      );
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw Error(
        "WorkOS API returned HTTP " +
          response.status +
          ". Check the environment key and resource indicator permissions.",
      );
    }
    return response.json().catch(() => {
      throw Error("Invalid WorkOS response.");
    });
  }
  const read = async (cursor?: string) => {
    const response = workosPage.safeParse(
      await request(
        resourcePath +
          "?limit=100" +
          (cursor ? "&after=" + encodeURIComponent(cursor) : ""),
      ),
    );
    if (!response.success)
      throw Error(
        "Unexpected WorkOS resource list. Check the selected API key or CLI profile.",
      );
    return response.data;
  };
  async function exists(url: string) {
    const seen = new Set<string>();
    let page = await read();
    for (;;) {
      if (page.data.some((item) => item.uri === url)) return true;
      const next = page.list_metadata.after;
      if (!next) return false;
      if (seen.has(next) || seen.size >= 100)
        throw Error("Invalid or excessive WorkOS resource pagination.");
      seen.add(next);
      page = await read(next);
    }
  }
  await read(); // Check access before creating a billable deployment.
  return async (url) => {
    if (await exists(url)) return "already-registered";
    try {
      const saved = z
        .object({ uri: z.literal(url) })
        .safeParse(await request(resourcePath, url));
      if (!saved.success)
        throw Error("Could not confirm the WorkOS resource URL.");
    } catch (error) {
      // Reconcile a concurrent registration or a lost POST response without
      // replaying the mutation or changing any existing/default indicator.
      signal?.throwIfAborted();
      if (await exists(url).catch(() => false)) return "already-registered";
      throw error;
    }
    if (!(await exists(url)))
      throw Error(
        "WorkOS has not confirmed the exact MCP URL yet. Retry registration.",
      );
    return "registered";
  };
}

export async function prepareRegistration(
  config: Provider,
  opts: RegistrationOptions,
  signal?: AbortSignal,
  cwd?: string,
): Promise<Register> {
  validateRegistration(config, { ...opts, register: true });
  const register =
    config.provider === "clerk"
      ? await clerkRegistration(config, opts, signal, cwd)
      : await workosRegistration(
          {
            ...opts,
            workosKey: opts.workosKey ?? (await workosKey(config.issuer)),
          },
          signal,
        );
  return async (url) => {
    signal?.throwIfAborted();
    const resource = new URL(url);
    if (
      resource.protocol !== "https:" ||
      resource.username ||
      resource.password ||
      resource.origin + resource.pathname !== url ||
      resource.href !== url ||
      url.includes("*")
    )
      throw Error("Expected the exact HTTPS MCP resource URL.");
    return register(url);
  };
}
