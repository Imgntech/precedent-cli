// A TypeScript copy of the check-decisions Action's glob matcher (A7.4): compileGlob, globMatch and their helpers from
// actions/check-decisions/index.mjs (GH-576), which compile no regular expression, so a hostile glob cannot make a
// hook backtrack. It is copied, not imported: the Action stays one file, and the CLI's build stays inside its package.
// tests/cli-repository.test.ts runs both on a fixed table and 2,000 generated pairs and requires the same answers.

/** A compiled glob, called as `match(path, path.split("/"))`. */
export type GlobMatcher = (path: string, folders: string[]) => boolean;

// Glob tokens other than a literal character.
const ONE = 1; // `?`: one character other than /
const STAR = 2; // `*`: any run of characters other than /
const ANY = 3; // `**` not followed by /: any run of characters, / included
const DIRS = 4; // `**/`: nothing, or any run of characters that ends in /
type Token = string | typeof ONE | typeof STAR | typeof ANY | typeof DIRS;

/**
 * A matcher for `glob`. A leading `./` or `/` is removed; a glob with no `/` matches a file name at any depth (`**\/`
 * is put in front); a trailing `/` matches everything below it (`**` is put after). `**\/` matches zero or more
 * folders, any other `**` matches anything including `/`, `*` matches within one folder and `?` one character other
 * than `/`.
 */
export function compileGlob(glob: string): GlobMatcher {
  let g = glob.replace(/^\.\//, "").replace(/^\//, "");
  if (!g.includes("/")) g = `**/${g}`;
  if (g.endsWith("/")) g += "**";
  const folders = g.split("/");
  return folders.every((f) => f === "**" || !f.includes("**")) ? folderMatcher(folders) : characterMatcher(g);
}

/** Whether `path` matches `glob`, as compileGlob says. */
export const globMatch = (glob: string, path: string): boolean => compileGlob(glob)(path, path.split("/"));

/** Whether one folder name matches a glob folder of literals, `*` and `?`: two pointers, back to the last `*` on a miss. */
function folderMatch(p: string, s: string): boolean {
  let i = 0, j = 0, star = -1, mark = 0;
  while (j < s.length) {
    if (i < p.length && p[i] === "*") {
      star = i++;
      mark = j;
    } else if (i < p.length && (p[i] === "?" || p[i] === s[j])) {
      i++;
      j++;
    } else if (star >= 0) {
      i = star + 1;
      j = ++mark;
    } else return false;
  }
  while (p[i] === "*") i++;
  return i === p.length;
}

/**
 * A glob whose every `**` is a whole folder, matched folder by folder. A `**` folder (null here) matches zero or more
 * folders; a final `**` matches one or more folders of any name, so it is a null and then `*`. The folders before the
 * first `**` and after the last are fixed to the path's start and end; the rest is matched greedily, going back only
 * to the last `**`.
 */
function folderMatcher(folders: string[]): GlobMatcher {
  const parts: (string | null)[] = folders.flatMap((f, i) => (f !== "**" ? [f] : i === folders.length - 1 ? [null, "*"] : [null]));
  const first = parts.indexOf(null);
  const head = first < 0 ? parts : parts.slice(0, first);
  const foot = first < 0 ? [] : parts.slice(parts.lastIndexOf(null) + 1);
  const middle = first < 0 ? [] : parts.slice(first, parts.lastIndexOf(null) + 1);
  return (_path, path) => {
    if (first < 0 ? path.length !== head.length : path.length < head.length + foot.length) return false;
    for (let i = 0; i < head.length; i++) if (!folderMatch(head[i] as string, path[i])) return false;
    const end = path.length - foot.length;
    for (let i = 0; i < foot.length; i++) if (!folderMatch(foot[i] as string, path[end + i])) return false;
    let i = 0, j = head.length, star = -1, mark = j;
    while (j < end) {
      if (i < middle.length && middle[i] === null) {
        star = i++;
        mark = j;
      } else if (i < middle.length && folderMatch(middle[i] as string, path[j])) {
        i++;
        j++;
      } else if (star >= 0) {
        i = star + 1;
        j = ++mark;
      } else return false;
    }
    while (middle[i] === null) i++;
    return i === middle.length;
  };
}

/**
 * Any other glob, from a version 2 file with a `**` inside a folder name: the path is read one character at a time
 * against the glob positions still live, so the cost is at most the glob's length times the path's. Not reentrant.
 */
function characterMatcher(g: string): GlobMatcher {
  const tokens: Token[] = [];
  for (let i = 0; i < g.length; i++) {
    if (g[i] === "*" && g[i + 1] === "*") {
      const slash = g[i + 2] === "/";
      tokens.push(slash ? DIRS : ANY);
      i += slash ? 2 : 1;
    } else tokens.push(g[i] === "*" ? STAR : g[i] === "?" ? ONE : g[i]);
  }
  const n = tokens.length;
  // State 2i: the glob up to token i matched the path so far. State 2i + 1: inside the `**/` at token i, before its /.
  // `seen` holds the step that last added a state, so a list never holds one twice and is never cleared.
  const seen = new Uint32Array(2 * n + 2);
  let lists = [new Int32Array(2 * n + 2), new Int32Array(2 * n + 2)];
  let list = lists[0], count = 0, step = 0;
  const begin = () => {
    if (++step === 0xffffffff) {
      seen.fill(0);
      step = 1;
    }
    [list] = lists = [lists[1], lists[0]];
    count = 0;
  };
  // Reaching token i also reaches the tokens after it while they can match nothing: every wildcard but `?`.
  const reach = (i: number) => {
    for (; i <= n; i++) {
      if (seen[2 * i] === step) return;
      seen[2 * i] = step;
      list[count++] = 2 * i;
      const t = tokens[i];
      if (t !== STAR && t !== ANY && t !== DIRS) return;
    }
  };
  const stayInside = (i: number) => {
    if (seen[2 * i + 1] === step) return;
    seen[2 * i + 1] = step;
    list[count++] = 2 * i + 1;
  };
  // A match covers the whole path, so the literal characters before the first wildcard and after the last one must
  // start and end it. Checking them first turns away most paths without reading them.
  const literal = (t: Token) => typeof t === "string";
  const first = tokens.findIndex((t) => !literal(t));
  const lead = tokens.slice(0, first < 0 ? n : first).join("");
  let last = n - 1;
  while (last >= 0 && literal(tokens[last])) last--;
  const tail = first < 0 ? "" : tokens.slice(last + 1).join("");
  return (path) => {
    if (path.length < lead.length + tail.length || !path.startsWith(lead) || !path.endsWith(tail)) return false;
    begin();
    reach(0);
    // By UTF-16 code unit, as the regular expression matched, so `?` is one unit of a surrogate pair.
    for (let k = 0; k < path.length; k++) {
      const c = path[k];
      const live = list, liveCount = count;
      begin();
      for (let j = 0; j < liveCount; j++) {
        const state = live[j], i = state >> 1, t = tokens[i];
        if (state & 1 || t === DIRS) {
          stayInside(i);
          if (c === "/") reach(i + 1);
        } else if (i === n) continue;
        else if (t === STAR) {
          if (c !== "/") reach(i);
        } else if (t === ANY) reach(i);
        else if (t === ONE ? c !== "/" : t === c) reach(i + 1);
      }
      if (!count) return false;
    }
    return seen[2 * n] === step;
  };
}
