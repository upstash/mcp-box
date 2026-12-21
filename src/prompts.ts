import * as clack from "@clack/prompts";
import { openBrowser } from "./login.js";
export { printable } from "./presentation.js";
export const ui = { ...clack, openBrowser };
export type Choice = { label: string; value: string; hint?: string };
export const abort = Symbol("cancel");
export const interrupted = Symbol("interrupted");
export async function answer<T>(prompt: Promise<T | symbol>) {
  const value = await prompt;
  if (ui.isCancel(value)) throw interrupted;
  return value as Exclude<T, symbol>;
}
export const choose = (message: string, options: Choice[]) =>
  answer(ui.select({ message, options }));
export const ask = (
  message: string,
  defaultValue?: string,
  validate?: (v: string) => string | undefined,
) =>
  answer(
    ui.text({
      message,
      defaultValue,
      placeholder: defaultValue,
      validate: (v) => validate?.(v?.trim() || defaultValue || ""),
    }),
  ).then((x) => x.trim() || defaultValue || "");
