import { app, argv, home, quote, state, type Plan } from "./plan.js";

// The Node image has Python but neither pip nor uv. Pin the installer and verify
// the release digest before extracting either executable.
export const installUV = `
if ! command -v uv >/dev/null || ! command -v uvx >/dev/null; then
  case "$(uname -m)" in
    aarch64) sha=1340e62da1ee3c1109764340e1247e8a1a232c30dde4a0f0548976dcaa90f06d ;;
    x86_64) sha=7c0c8069053e6e99e5911ff32b916be571f3419cd8e11bd28fb7da2c7dcaa553 ;;
    *) echo "Unsupported CPU for uv" >&2; exit 1 ;;
  esac
  curl -fsSL --retry 3 -o ${state}/uv.tgz "https://github.com/astral-sh/uv/releases/download/0.11.1/uv-$(uname -m)-unknown-linux-gnu.tar.gz"
  echo "$sha  ${state}/uv.tgz" | sha256sum -c -
  tar -xzf ${state}/uv.tgz --strip-components=1 -C ${state}/bin
  rm ${state}/uv.tgz
fi`;

export const paths = `export PATH="${state}/manager/node_modules/.bin:${state}/bin:$PATH"`;
export function setup(p: Plan) {
  const gateway = p.summary.transport === "stdio";
  const uv =
    gateway ||
    p.summary.runtime === "python" ||
    ["uv", "uvx"].includes(p.launch[0]);
  return [
    "set -eu",
    "umask 077",
    `mkdir -p ${state}/bin ${app}`,
    paths,
    uv ? installUV : "",
    gateway
      ? `uv venv --python "$(command -v python3)" ${state}/proxy && uv pip install --python ${state}/proxy/bin/python 'mcp-proxy==0.15.2'`
      : "",
  ].join("\n");
}

export function launchScript(p: Plan, hostname: string) {
  const { transport, port } = p.summary;
  // The public URL proxy forwards the container IP as Host. It can change on resume.
  const gateway =
    transport === "stdio"
      ? `${state}/proxy/bin/mcp-proxy --stateless --allowed-host ${quote(hostname)} --allowed-host "$(hostname -i | cut -d ' ' -f 1):${port}" --host 0.0.0.0 --port ${port} --pass-environment -- `
      : "";

  return (
    [
      `#!/bin/sh`,
      "set -eu",
      "umask 077",
      paths,
      `cd ${quote(app + "/" + (p.source?.subdir ?? "."))}`,
      transport === "http" ? `export PORT=${port} HOST=0.0.0.0` : "",
      "export npm_config_yes=true npm_config_prefer_offline=true",
      // The init command stored in the API contains only the pathname of this script.
      // Let the browser image own Chromium and its profile. CDP stays on loopback.
      p.managedBrowser
        ? `python3 /opt/runner/browser-control.py browser >>${state}/server.log 2>&1`
        : "",
      `. ${state}/env.sh`,
      `exec ${gateway}${argv(p.launch)} >>${state}/server.log 2>&1`,
    ].join("\n") + "\n"
  );
}
export const initCommand = `exec sh ${state}/start.sh`;
export const setupDir = `cd ${home} && umask 077 && mkdir -p ${state} ${app}`;
export function buildScript(p: Plan) {
  const cmd = p.launch;
  // Materialize npx packages before the first boot. The npm cache survives pause.
  const pkg = cmd[0] === "npx" && cmd.slice(1).find((a) => !a.startsWith("-"));
  const warm =
    pkg &&
    /^(@[\w.-]+\/)?[\w.-]+(@[\w.-]+)?$/.test(pkg) &&
    cmd.slice(1, cmd.indexOf(pkg)).every((a) => a === "-y" || a === "--yes");
  return (
    [
      "set -eu",
      paths,
      `cd ${quote(app + "/" + (p.source?.subdir ?? "."))}`,
      p.build ?? "",
      warm ? `npm exec --yes --package=${quote(pkg)} -- node --version` : "",
    ].join("\n") + "\n"
  );
}
export const start = `cd ${home} || exit 1
umask 077
nohup sh ${state}/start.sh </dev/null >>${state}/server.log 2>&1 &
echo $! >${state}/pid`;
