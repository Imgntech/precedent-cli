// GH-1014: one look for every human line the CLI prints. Colour is decided per stream (stdout lines by stdout, stderr
// lines by stderr) and never reaches `--json`, non-terminal output or `hooks run`. Nothing here changes a message's
// text: with `on` false every function returns its input unchanged, so stripping the escapes gives the old output.
import { styleText } from "node:util";
import type { Env } from "./paths.mjs";

/** The seven roles, mapped from DESIGN.md's "Command line" section. */
export type Role = "heading" | "chosen" | "success" | "attention" | "error" | "muted" | "command";

/** The kinds of human line: progress (default colour), outcome (success), error (error) and warning (attention). */
export type LineKind = "progress" | "outcome" | "error" | "warning";

/** A role's terminal format, for `util.styleText`. */
const FORMAT: Record<Role, string> = {
  heading: "bold",
  chosen: "blue",
  success: "green",
  attention: "yellow",
  error: "red",
  muted: "dim",
  command: "cyan",
};

/**
 * Whether colour should be used for `stream`: its `isTTY`, no `NO_COLOR`, and not `TERM=dumb`. `FORCE_COLOR` set to a
 * non-empty value other than `0` turns it on even when the stream is not a TTY.
 */
export function colourOn(stream: unknown, env: Env): boolean {
  const forced = typeof env.FORCE_COLOR === "string" && env.FORCE_COLOR !== "" && env.FORCE_COLOR !== "0";
  if (!(stream && (stream as { isTTY?: boolean }).isTTY) && !forced) return false;
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== "") return false;
  if (env.TERM === "dumb") return false;
  return true;
}

/**
 * `text` in `role`'s colour, or unchanged when colour is off. `colourOn` has already decided, so `styleText` is told
 * not to check the process streams again (a test's capture is a terminal even when this process's stdout is not).
 */
export function paint(role: Role, text: string, on: boolean): string {
  return on ? styleText(FORMAT[role] as Parameters<typeof styleText>[0], text, { validateStream: false }) : text;
}

/** The CLI's own subcommands, from the dispatcher in `precedent.mts`. */
const PRECEDENT_SUBCOMMANDS = "sign-in|sign-out|status|sync|search|show|check|setup|upgrade|uninstall|hooks|prompt-search|help";
/** The subcommands that follow an assistant's name in `copy.mts`. */
const ASSISTANT_SUBCOMMANDS = "mcp";
/** A command's flags, as GH-1014 settles them. */
const FLAGS = "(?: --?[a-z][a-z-]*(?:[ =][^\\s.,]+)?)*";

/**
 * A run of text a person can type: `npx @imgntech/precedent-cli` or `precedent` and one of its own subcommands, or an
 * assistant's name and one of its subcommands, each with a flag tail. Only those subcommands follow, so prose such as
 * "Hooks run precedent on this computer" and "the precedent command works" is left plain.
 */
const COMMAND = new RegExp(
  `\\b(?:npx @imgntech\\/precedent-cli|precedent) (?:${PRECEDENT_SUBCOMMANDS})(?: (?:on|off|run))?${FLAGS}` +
    `|\\b(?:claude|codex|opencode|agy) (?:${ASSISTANT_SUBCOMMANDS})${FLAGS}`,
  "g",
);

/** `text` cut into command runs and the rest, in order. */
function segments(text: string): { text: string; command: boolean }[] {
  const out: { text: string; command: boolean }[] = [];
  let last = 0;
  for (const match of text.matchAll(COMMAND)) {
    if (match.index > last) out.push({ text: text.slice(last, match.index), command: false });
    out.push({ text: match[0], command: true });
    last = match.index + match[0].length;
  }
  if (last < text.length) out.push({ text: text.slice(last), command: false });
  return out.length > 0 ? out : [{ text, command: false }];
}

/** Paints `text` in `role` (or plain), with every command run in the `command` role. An empty string stays empty. */
function styled(text: string, role: Role | null, on: boolean): string {
  if (!on || text === "") return text;
  return segments(text).map((segment) => {
    if (segment.text === "") return "";
    return segment.command ? paint("command", segment.text, on) : role ? paint(role, segment.text, on) : segment.text;
  }).join("");
}

/** Paints every command run in `text` with the `command` role; nothing else changes. */
export function highlightCommands(text: string, on: boolean): string {
  return styled(text, null, on);
}

/** One human line of `kind`, with its role and its command runs painted. Unchanged when colour is off. */
export function line(kind: LineKind, text: string, on: boolean): string {
  const role: Role | null = kind === "outcome" ? "success" : kind === "error" ? "error" : kind === "warning" ? "attention" : null;
  return styled(text, role, on);
}

/**
 * A line whose label ("the text before the first `: `") is a heading and whose value is either plain or, when
 * `attention` is set, the `attention` role. Status uses this, so its labels read as labels and only the values that
 * need action now are coloured (criterion 6).
 */
export function labelLine(text: string, attention: boolean, on: boolean): string {
  if (!on) return text;
  const at = text.indexOf(": ");
  if (at < 0) return styled(text, attention ? "attention" : null, on);
  return styled(text.slice(0, at + 2), "heading", on) + styled(text.slice(at + 2), attention ? "attention" : null, on);
}
