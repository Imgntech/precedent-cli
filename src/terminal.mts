// TTY detection and the y/N question. No colour: no command writes an ANSI escape (GH-859 settled detail 13).
import { createInterface } from "node:readline";

/** Where a command writes: process.stdout and process.stderr, or a test's capture. */
export type Output = { write(chunk: string): unknown };

export function isTty(stream: unknown): boolean {
  return Boolean(stream && (stream as { isTTY?: boolean }).isTTY);
}

/** Asks once. Only `y` or `yes`, in any case, answers yes; anything else, including the end of input, is No. */
export async function askYesNo(question: string, input: NodeJS.ReadableStream, output: Output): Promise<boolean> {
  const reader = questionReader(input);
  try {
    return await reader.ask(question, output);
  } finally {
    reader.close();
  }
}

export type QuestionReader = {
  /** Writes the question and resolves true only for `y` or `yes`, in any case; the end of input is No. */
  ask(question: string, output: Output): Promise<boolean>;
  close(): void;
};

/**
 * One line reader for a whole command (GH-855 settled detail 32): every question is answered from it, so an answer
 * typed ahead for a later question is kept for that question. Nothing is read from the stream until the first
 * question is asked.
 */
export function questionReader(input: NodeJS.ReadableStream): QuestionReader {
  let rl: ReturnType<typeof createInterface> | null = null;
  const queued: string[] = [];
  let ended = false;
  let waiting: ((line: string | null) => void) | null = null;
  const deliver = (line: string | null) => {
    const w = waiting;
    waiting = null;
    w?.(line);
  };
  const open = () => {
    rl = createInterface({ input, terminal: false });
    rl.on("line", (line: string) => (waiting ? deliver(line) : queued.push(line)));
    rl.on("close", () => {
      ended = true;
      deliver(null);
    });
  };
  return {
    async ask(question, output) {
      if (!rl) open();
      output.write(question);
      const answer = queued.length > 0 ? queued.shift()! : ended ? null : await new Promise<string | null>((resolve) => { waiting = resolve; });
      return answer !== null && /^(?:y|yes)$/i.test(answer.trim());
    },
    close() {
      rl?.close();
    },
  };
}
