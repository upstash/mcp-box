import type { BoxHandle as Box } from "./control.js";
import { state } from "./plan.js";
import { clean } from "./diagnostics.js";
import { accent, printable } from "./presentation.js";

export type Phase =
  | "Prepare"
  | "Provision"
  | "Build"
  | "Configure"
  | "Start"
  | "Verify"
  | "Register"
  | "Cleanup";
export type Report = (message: string, phase?: Phase | "notice") => void;

const completed: Record<Phase, string> = {
  Prepare: "Project checked",
  Provision: "Box and Redis ready",
  Build: "Server and gateway installed",
  Configure: "Endpoints configured",
  Start: "Gateway started",
  Verify: "Access verified",
  Register: "MCP URL registered",
  Cleanup: "Cleanup finished",
};

function elapsed(start: number) {
  const seconds = Math.max(0, Math.floor((Date.now() - start) / 1000));
  const minutes = String(Math.floor(seconds / 60)).padStart(2, "0");
  return minutes + ":" + String(seconds % 60).padStart(2, "0");
}

// A single transient line keeps each phase visible without taking over stdin
// or installing signal handlers. Pipes retain the full plain-text event log.
export async function withDeploymentProgress<T>(
  write: (line: string) => void,
  run: (step: Report) => Promise<T>,
  options: {
    terminal?: Pick<NodeJS.WriteStream, "columns" | "isTTY" | "write">;
    incomplete?: (result: T) => boolean;
  } = {},
) {
  const start = Date.now();
  const stream = options.terminal ?? process.stderr;
  const live = options.terminal && stream.isTTY && stream.columns >= 42;
  let timer: NodeJS.Timeout | undefined;
  let phase: Phase = "Prepare";
  let active = "";
  const line = (message: string) => write(`[${elapsed(start)}] ${message}`);
  function draw() {
    const prefix = `  ${elapsed(start)}  ${phase.padEnd(9)}  `;
    const width = Math.max(0, stream.columns - prefix.length - 2);
    const text = active.length > width ? active.slice(0, width) + "…" : active;
    stream.write("\r\x1b[2K" + accent(prefix, 36, stream) + text);
  }
  function finish(status: "done" | "failed" | "pending") {
    if (!live || !active) return;
    const [mark, color] =
      status === "done"
        ? (["✓", 32] as const)
        : status === "pending"
          ? (["!", 33] as const)
          : (["×", 31] as const);
    const detail = status === "done" ? completed[phase] : phase + "  " + active;
    stream.write(
      "\r\x1b[2K" +
        accent(mark, color, stream) +
        ` ${elapsed(start)}  ${detail}\n`,
    );
    active = "";
  }
  const step: Report = (message, next) => {
    clearInterval(timer);
    if (live) {
      if (next === "notice") {
        stream.write("\r\x1b[2K");
        line(message);
        if (phase === "Cleanup") active = "";
      } else {
        if (next && next !== phase) {
          finish(next === "Cleanup" ? "failed" : "done");
          phase = next;
        }
        active = printable(clean(message));
      }
      if (active) {
        draw();
        timer = setInterval(draw, 1000);
      }
      return;
    }
    line(message);
    if (next === "notice") return;
    const since = Date.now();
    timer = setInterval(() => {
      const seconds = Math.floor((Date.now() - since) / 1000);
      line(`${message} (${seconds}s in this step)`);
    }, 10_000);
  };
  try {
    const result = await run(step);
    const incomplete = options.incomplete?.(result);
    if (live) finish(incomplete ? "pending" : "done");
    else line(incomplete ? "Deployment needs setup" : "Deployment complete");
    return result;
  } catch (error) {
    finish("failed");
    throw error;
  } finally {
    clearInterval(timer);
  }
}

// Fetch both ends in one bounded request. Discard partial lines at
// the cut so a credential spanning the boundary cannot leak in part.
export const deploymentLogCommand = `log=${state}/server.log
if [ "$(wc -c < "$log")" -gt 65536 ]; then
  head -c 32768 "$log" | sed '$d'
  tail -c 32768 "$log" | sed '1d'
else
  tail -c 65536 "$log"
fi`;

// One tail process keeps its own position, even when consecutive lines match.
// Redact only after reassembling lines split across WebSocket frames.
export async function followLogs(
  box: Box,
  count: number,
  print: (lines: string[]) => void,
) {
  const decoder = new TextDecoder();
  let pending = "";
  const session = await box.exec.session({
    argv: ["tail", "-n", String(count), "-F", state + "/server.log"],
    onStdout(chunk) {
      const lines = (pending + decoder.decode(chunk, { stream: true })).split(
        /\r?\n/,
      );
      pending = lines.pop()!;
      if (pending.length > 1024 * 1024)
        throw Error("Log line exceeds 1 MiB. Stopping log stream.");
      if (lines.length) print(lines);
    },
  });
  try {
    const code = await session.wait();
    if (code !== 0) throw Error(`Log stream ended with exit code ${code}.`);
    pending += decoder.decode();
    if (pending) print([pending]);
  } finally {
    session.close();
  }
}
