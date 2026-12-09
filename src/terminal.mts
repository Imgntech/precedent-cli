// GH-1014: TTY detection and the one y/N prompt. clack draws the prompt chrome (its own box characters and symbols),
// so no command writes one by hand. Colour and styling live in `style.mts`, never here.
import { EventEmitter } from "node:events";
import type { Readable, Writable } from "node:stream";

/** Where a command writes: process.stdout and process.stderr, or a test's capture. */
export type Output = { write(chunk: string): unknown };

export function isTty(stream: unknown): boolean {
  return Boolean(stream && (stream as { isTTY?: boolean }).isTTY);
}

export type AskOptions = {
  /** The stream the answer is read from. */
  stdin: NodeJS.ReadableStream;
  /** The stream the prompt is drawn on. */
  output: Output;
  /**
   * Whether Return alone answers Yes. False for every y/N question, whose text ends in `[y/N]`; GH-1015's install
   * confirmation passes true, so its drawn default is Yes and Return accepts the plan.
   */
  initialValue?: boolean;
};

/** Whether both streams are a terminal, so clack may ask a question on them. */
export function canAsk(o: AskOptions): boolean {
  return isTty(o.stdin) && isTty(o.output);
}

/**
 * clack draws on a Node `Writable`: an object with `write`, `on` and `removeListener`. A real process stream is one,
 * but a test's capture is a bare `{ write }`, so one that is not an emitter is wrapped, keeping its `isTTY` and
 * `columns` so clack still sizes the prompt.
 */
export function asWritable(output: Output): Writable {
  const candidate = output as unknown as { on?: unknown; columns?: number };
  if (typeof candidate.on === "function") return output as unknown as Writable;
  const emitter = new EventEmitter() as unknown as Writable & { write(chunk: string): boolean; columns?: number };
  emitter.write = (chunk: string) => { output.write(chunk); return true; };
  emitter.columns = candidate.columns;
  return emitter;
}

/**
 * Asks one y/N question with clack's `confirm`, reading from `o.stdin` and drawing on `o.output`. A cancel (Ctrl-C, or
 * anywhere clack reports `isCancel`) counts as No, and so does a stream that is not a terminal, which callers refuse
 * before asking, and a stream that has ended. Only Yes, from `y` and return, is true.
 */
export async function ask(question: string, o: AskOptions): Promise<boolean> {
  if (!canAsk(o)) return false;
  const input = o.stdin as unknown as Readable & { setRawMode?: (mode: boolean) => void };
  // A stream that has already ended can answer nothing: No, at once, rather than a prompt waiting for ever.
  if (input.readableEnded) return false;
  // clack toggles raw mode on a terminal; a test's fake stream carries only `isTTY`, so give it a no-op.
  if (typeof input.setRawMode !== "function") input.setRawMode = () => undefined;
  // Loaded only when a question is asked, so a command that never prompts (`status`, `hooks run`, a `--yes` run) never
  // loads the vendor bundle, and a tsc-only build still runs it.
  const { confirm, isCancel } = await import("./vendor.mjs");
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      input.removeListener("end", onEnd);
      input.removeListener("close", onEnd);
      resolve(value);
    };
    // The end of the input is a cancel, as a Ctrl-C is, so a question nothing can answer never hangs a run. A real
    // terminal's stdin does not end while a prompt is open, so this changes nothing there.
    // Deferred by a microtask, so an answer already in the ended stream (clack resolves from a `data` handler, whose
    // `.then` is a microtask) wins over the end.
    const onEnd = () => queueMicrotask(() => finish(false));
    input.once("end", onEnd);
    input.once("close", onEnd);
    confirm({
      message: question.trimEnd(),
      // A y/N question ends in `[y/N]`, so return alone is No (clack's own default is Yes); the interactive install
      // confirmation passes true, so Return accepts.
      initialValue: o.initialValue ?? false,
      input,
      output: asWritable(o.output),
    }).then((answer) => finish(!isCancel(answer) && answer === true), () => finish(false));
  });
}
