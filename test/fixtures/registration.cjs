// Run as an isolated fake provider CLI from a temporary directory.
const fs = require("node:fs");
const path = require("node:path");
const file = (name) => path.join(__dirname, name);
const mode = fs.readFileSync(file("mode"), "utf8");
const args = process.argv.slice(2);
if (
  process.env.UPSTASH_BOX_API_KEY ||
  process.env.UPSTASH_REDIS_REST_TOKEN ||
  process.env.RESEND_API_KEY ||
  process.env.WORKOS_API_KEY ||
  (!args.includes("--json") && args.join(" ") !== "auth login")
)
  process.exit(3);
fs.appendFileSync(file("trace"), JSON.stringify(args) + "\n");
if (args[0] === "auth") {
  fs.writeFileSync(file("authenticated"), "ok");
  process.exit(0);
}
if (args[0] === "apps") {
  if (!fs.existsSync(file("authenticated"))) {
    console.error(JSON.stringify({ error: { code: "auth_required" } }));
    process.exit(1);
  }
  const app = {
    application_id: "app_demo",
    name: "sample",
    instances: [
      { instance_id: "ins_prod", environment_type: "production" },
      { instance_id: "ins_dev", environment_type: "development" },
    ],
  };
  if (args[1] === "create") {
    fs.writeFileSync(file("created"), "ok");
    if (mode === "lost-app") process.exit(2);
    console.log(JSON.stringify(app));
  } else
    console.log(JSON.stringify(fs.existsSync(file("created")) ? [app] : []));
  process.exit(0);
}
if (mode === "failure") {
  console.error("sensitive response");
  process.exit(2);
}
if (args[0] === "api") {
  if (process.env.WORKOS_API_URL !== "https://api.workos.com") process.exit(4);
  const saved = file("resource");
  if (args.includes("--yes")) {
    const body = args[args.indexOf("--data") + 1];
    fs.writeFileSync(saved, body);
    console.log(body);
  } else
    console.log(
      JSON.stringify({
        data: [
          { uri: "https://another.invalid", default: true },
          ...(fs.existsSync(saved)
            ? [JSON.parse(fs.readFileSync(saved, "utf8"))]
            : []),
        ],
        list_metadata: { after: null },
      }),
    );
} else {
  const uri = args[3];
  const preview = args.includes("--dry-run");
  const checked = args[2] === "check";
  console.log(
    JSON.stringify({
      application_id: mode === "different-app" ? "app_other" : "app_demo",
      instance_id: mode === "new-app" ? "ins_dev" : "ins_prod",
      resource_url: uri,
      authorization_server: {
        issuer:
          mode === "issuer"
            ? "https://wrong.invalid"
            : "https://auth.example.invalid",
        audience: mode === "audience" ? "https://wrong.invalid" : uri,
      },
      dry_run: preview,
      configuration: {
        status: mode === "existing" ? "unchanged" : "created",
        enabled_settings: ["settings", "new-app"].includes(mode)
          ? ["aud_claim_enabled"]
          : [],
        blockers: mode === "blockers" ? [{}] : [],
      },
      passed: checked && mode !== "bad-check",
    }),
  );
}
