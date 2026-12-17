import type { Box } from "@upstash/box";
import { state } from "./plan.js";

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
