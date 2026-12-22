import type { Options } from "./plan.js";
import { ui, abort, answer, choose, ask, printable } from "./prompts.js";
import { clerkApps, clerkInstance, createClerkApp } from "./registration.js";
import { createWorkOS, savedWorkOS, workosKey } from "./workos.js";
import { protect } from "./diagnostics.js";
import { issuerSchema, orgSchema } from "./provider.js";

type NewProvider = "clerk" | "workos";

async function manualIssuer(opts: Options, provider: NewProvider) {
  opts.oauth = provider;
  const clerk = provider === "clerk";
  ui.log.info(
    clerk
      ? "Copy the Frontend API URL from https://dashboard.clerk.com/~/api-keys"
      : "Copy your AuthKit domain from https://dashboard.workos.com and include https://.",
  );
  opts.issuer = await ask(
    clerk ? "Clerk Frontend API URL" : "WorkOS AuthKit URL",
    undefined,
    (value) =>
      issuerSchema.safeParse(value).success
        ? undefined
        : "Enter the HTTPS origin without a path.",
  );
  if (clerk) {
    const target = await choose("Register the URL using a linked Clerk app?", [
      { label: "Development", value: "dev" },
      { label: "Production", value: "prod" },
      { label: "Register manually", value: "manual" },
    ]);
    opts.register = target !== "manual";
    if (opts.register) {
      opts.clerkInstance = target;
      opts.allowClerkSettings = await answer(
        ui.confirm({
          message:
            "Allow Clerk to enable audience claims and Client ID Metadata Documents across the linked instance?",
          initialValue: false,
        }),
      );
    }
  } else {
    const mode = await choose(
      "Register the URL in the matching WorkOS environment?",
      [
        process.env.WORKOS_API_KEY
          ? { label: "Use WORKOS_API_KEY", value: "environment" }
          : {
              label: "Use the active WorkOS CLI profile",
              value: "profile",
              hint: "Requires a profile with an environment key",
            },
        { label: "Enter an environment API key", value: "key" },
        { label: "Register manually", value: "manual" },
      ],
    );
    opts.register = mode !== "manual";
    if (mode === "environment") opts.workosKey = process.env.WORKOS_API_KEY;
    if (mode === "key" && !opts.dryRun) {
      opts.workosKey = await answer(
        ui.password({
          message: "WorkOS API key (kept local)",
          validate: (value) =>
            value && /^sk_[a-zA-Z0-9_-]+$/.test(value)
              ? undefined
              : "Enter an API key starting with sk_",
        }),
      );
      protect(opts.workosKey);
    }
  }
}

export async function providerSetup(
  opts: Options,
  provider: NewProvider,
): Promise<NewProvider | undefined> {
  ui.log.warn(
    "Everyone who can sign in and authorize this MCP can use its enabled tools and shared credentials. Review who can sign up before sharing the URL.",
  );
  if (provider === "clerk") {
    const mode = await choose("Set up Clerk", [
      {
        label: "Sign in or create a Clerk account",
        hint: "Choose an app or create one. Opens your browser if needed",
        value: "auto",
      },
      {
        label: "Enter my issuer URL",
        hint: "Manual or linked project setup",
        value: "manual",
      },
    ]);
    if (mode === "manual") {
      await manualIssuer(opts, provider);
    } else {
      if (opts.dryRun) return "clerk";
      ui.log.info(
        "Looking up your apps with the Clerk CLI. A temporary copy will be downloaded if needed.",
      );
      const apps = await clerkApps(() =>
        ui.log.info(
          "Opening Clerk in your browser. Sign in or create an account to continue.",
        ),
      );
      const instances = apps.flatMap((a) =>
        a.instances.map((i) => ({
          app: a.application_id,
          instance: i.instance_id,
          label: printable(
            (a.name || a.application_id) + " · " + i.environment_type,
          ),
        })),
      );
      const duplicate = apps.some((a) => a.name === opts.name);
      const selected = !apps.length
        ? "new"
        : await choose("Which Clerk application should protect this server?", [
            ...(!duplicate
              ? [
                  {
                    label: "Create " + opts.name + " in Clerk",
                    value: "new",
                    hint: "Development instance",
                  },
                ]
              : []),
            ...instances.map((item, i) => ({
              value: String(i),
              label: item.label,
              hint: item.app + " / " + item.instance,
            })),
            { value: "cancel", label: "Cancel" },
          ]);
      if (selected === "cancel") throw abort;
      if (selected === "new") return "clerk";
      const { app, instance } = instances[Number(selected)];
      opts.oauth = "clerk";
      opts.register = true;
      opts.clerkApp = app;
      opts.clerkInstance = instance;
      const selectedInstance = await clerkInstance(opts);
      opts.issuer = selectedInstance.issuer;
      if (selectedInstance.requiresSettings) {
        opts.allowClerkSettings = await answer(
          ui.confirm({
            message:
              "Allow Clerk to enable audience claims and Client ID Metadata Documents across this instance?",
            initialValue: false,
          }),
        );
        if (!opts.allowClerkSettings) throw abort;
      }
      ui.log.success("Found Clerk issuer " + opts.issuer);
    }
  } else {
    const saved = opts.dryRun ? [] : await savedWorkOS();
    const selected = await choose("Set up WorkOS AuthKit", [
      ...saved.map((item) => ({
        label: "Reuse " + item.issuer,
        value: item.clientId,
        hint: item.claimable ? "Unclaimed sandbox" : "Claimed environment",
      })),
      {
        label: "Create a WorkOS sandbox",
        hint: "No account needed to start. Claim later to manage client settings",
        value: "new",
      },
      {
        label: "Use an existing environment",
        hint: "Enter your AuthKit domain",
        value: "manual",
      },
    ]);
    if (selected === "new") return "workos";
    if (selected === "manual") await manualIssuer(opts, provider);
    else {
      opts.oauth = "workos";
      opts.register = true;
      opts.issuer = saved.find((item) => item.clientId === selected)!.issuer;
      opts.workosKey = await workosKey(opts.issuer);
    }
  }
  opts.oauthOrg =
    (await ask(
      "Restrict to an organization ID (optional)",
      undefined,
      (value) =>
        !value || orgSchema.safeParse(value).success
          ? undefined
          : "Enter an organization ID starting with org_.",
    )) || undefined;
  return;
}

export async function offerClaim() {
  const choice = await ui.confirm({
    message:
      "Open WorkOS to claim your sandbox and manage MCP client registration?",
    initialValue: true,
  });
  return !ui.isCancel(choice) && choice;
}

// Provider accounts are independent of the Box. Create only after the full
// review. Keep credentials available locally if the subsequent build fails.
export async function provisionProvider(kind: NewProvider, opts: Options) {
  opts.oauth = kind;
  opts.register = true;
  if (kind === "clerk") {
    ui.log.info("Creating a development application in Clerk");
    Object.assign(opts, await createClerkApp(opts.name!));
    ui.log.success(
      "Created Clerk app " +
        opts.clerkApp +
        ". You can select this app again if deployment fails.",
    );
    opts.issuer = (await clerkInstance(opts)).issuer;
    opts.allowClerkSettings = true;
    ui.log.success("Found Clerk issuer " + opts.issuer);
    return;
  }
  ui.log.info("Creating a WorkOS sandbox");
  const data = await createWorkOS();
  opts.issuer = data.issuer;
  opts.workosKey = await workosKey(data.issuer);
  if (!opts.workosKey)
    throw Error("Could not read the new WorkOS sandbox credentials.");
  ui.log.success(
    "Saved " +
      data.issuer +
      " locally. Claim it any time with npx @upstash/mcp-box workos claim " +
      data.clientId,
  );
  return data.clientId;
}
