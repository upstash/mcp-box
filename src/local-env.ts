import { delimiter, isAbsolute } from "node:path";

// A browser opener or provider CLI only needs desktop and filesystem settings.
// In particular, never pass through Box keys or Redis write credentials.
export function desktopEnvironment() {
  const env: NodeJS.ProcessEnv = {};
  for (const key of [
    "HOME",
    "USER",
    "PATH",
    "TMPDIR",
    "TEMP",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "SystemRoot",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_RUNTIME_DIR",
    "DBUS_SESSION_BUS_ADDRESS",
    "DISPLAY",
    "WAYLAND_DISPLAY",
  ])
    if (process.env[key]) env[key] = process.env[key];
  // npx adds the source project's binaries to PATH. Never run its copy
  // of a browser opener or provider CLI with the user's account.
  env.PATH = (env.PATH ?? "")
    .split(delimiter)
    .filter(
      (p) => isAbsolute(p) && !/[\\/]node_modules[\\/]\.bin[\\/]?$/i.test(p),
    )
    .join(delimiter);
  return env;
}
