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
  return [
    "set -eu",
    "umask 077",
    `mkdir -p ${state}/bin ${app}`,
    paths,
    installUV,
    `uv venv --python "$(command -v python3)" ${state}/admin && uv pip install --python ${state}/admin/bin/python 'aiohttp==3.14.5'${p.summary.oauth || p.switchable ? " 'PyJWT[crypto]==2.15.1'" : ""}`,
    gateway
      ? `uv venv --python "$(command -v python3)" ${state}/proxy && uv pip install --python ${state}/proxy/bin/python 'mcp-proxy==0.15.2'`
      : "",
  ].join("\n");
}

export function launchScript(p: Plan, hostname: string) {
  const { transport, port } = p.summary;
  const supervisor = `${state}/admin/bin/python -I ${state}/gateway.py `;
  const listener = `--allowed-host 127.0.0.1:${port} --host 127.0.0.1`;
  const gateway =
    transport === "stdio"
      ? `${state}/proxy/bin/mcp-proxy --stateless --allowed-host ${quote(hostname)} ${listener} --port ${port} --pass-environment -- `
      : "";

  return (
    [
      `#!/bin/sh`,
      "set -eu",
      "umask 077",
      paths,
      `cd ${quote(app + "/" + (p.source?.subdir ?? "."))}`,
      "export npm_config_yes=true npm_config_prefer_offline=true",
      // The preview and readiness probe use this exact listener.
      transport === "http" ? `export PORT=${port} HOST=127.0.0.1` : "",
      `exec python3 -I -S ${state}/log_filter.py ${supervisor}${gateway}${argv(p.launch)}`,
    ].join("\n") + "\n"
  );
}
export const initCommand = `exec sh ${state}/start.sh`;
// Keep stdout/stderr on the Box's memory filesystem. A stable symlink also
// lets logs and follow work for existing deployments with disk-backed logs.
export const setupDir = `cd ${home} && umask 077 && mkdir -p ${state} ${app} &&
test -w /dev/shm && ln -s /dev/shm/mcp-box-server.log ${state}/server.log`;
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
