// The diff window (diff.html, opened by double-clicking a row in the Commits
// tab): everything that changed from one commit to another, drawn by
// Hunkwork's renderer. The Commits tab follows first parents, so for a row
// that is everything since the row below it — for a merge, the whole merged
// branch, whose commits are listed down the side.

import { invoke } from "@tauri-apps/api/core";
import { fileOrder, fileTreeRows, renderPatch, type PatchFile } from "@afitzgerald/hunkwork-web";
import "@afitzgerald/hunkwork-web/patch.css";
import { icons } from "./icons";

export interface DiffTarget {
  /** Older commit; none for a first commit (everything in it is added). */
  from: string | null;
  to: string;
}

interface Commit {
  hash: string;
  shortHash: string;
  authorName: string;
  date: string;
  subject: string;
  isMerge: boolean;
}

interface FileDiff extends PatchFile {
  previousPath: string | null;
  status: "added" | "deleted" | "renamed" | "modified";
  binary: boolean;
  patch: string;
}

interface RangeDiff {
  commits: Commit[];
  moreCommits: boolean;
  files: FileDiff[];
}

/** Files with more patch lines than this start folded, so the window opens quickly. */
export const LARGE_FILE_LINES = 3000;
const MODE_KEY = "gestalt.diff.split";
const WRAP_KEY = "gestalt.diff.wrap";

function stored(key: string): boolean {
  try {
    return localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
}

function store(key: string, on: boolean) {
  try {
    localStorage.setItem(key, on ? "1" : "0");
  } catch {
    /* storage unavailable: the choice lasts this window only */
  }
}

/** Lines added and removed in a patch (hunk headers and "\ No newline" skipped). */
export function lineCounts(patch: string): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const line of patch.split("\n")) {
    if (line.startsWith("+")) added++;
    else if (line.startsWith("-")) removed++;
  }
  return { added, removed };
}

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = "") => {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text) e.textContent = text;
  return e;
};

function counts(c: { added: number; removed: number }): HTMLElement {
  const span = el("span", "diff-counts");
  span.append(el("span", "diff-added", `+${c.added}`), el("span", "diff-removed", `−${c.removed}`));
  return span;
}

const STATUS_LETTER = { added: "A", deleted: "D", renamed: "R", modified: "M" } as const;

function statusBadge(f: FileDiff): HTMLElement {
  const b = el("span", `diff-status ${f.status}`, STATUS_LETTER[f.status]);
  b.title = f.status;
  return b;
}

/** Fill `root` (the window's body) with the changes from `target.from` to `target.to`. */
export async function mountDiffView(root: HTMLElement, target: DiffTarget): Promise<void> {
  const short = (h: string) => h.slice(0, 7);
  const bar = el("div", "action-bar diff-toolbar");
  const range = el("span", "diff-range");
  range.append(...(target.from ? [el("code", "", short(target.from)), " → "] : []), el("code", "", short(target.to)));
  const summary = el("span", "hint", "Loading…");
  const spacer = el("span", "spacer");
  const unified = el("button", "", "Unified");
  const split = el("button", "", "Split");
  const modes = el("div", "segmented");
  modes.append(unified, split);
  const wrapBox = el("input");
  wrapBox.type = "checkbox";
  const wrapLabel = el("label", "diff-wrap");
  wrapLabel.append(wrapBox, " Wrap");
  bar.append(range, summary, spacer, modes, wrapLabel);

  const side = el("aside", "diff-side");
  const main = el("main", "diff-main");
  const layout = el("div", "diff-layout");
  layout.append(side, main);
  root.replaceChildren(bar, layout);

  let data: RangeDiff;
  try {
    data = await invoke<RangeDiff>("git_range_diff", { from: target.from, to: target.to });
  } catch (e) {
    summary.textContent = "";
    main.append(el("div", "notice error", String(e)));
    return;
  }

  const files = fileOrder(data.files);
  const stats = files.map((f) => lineCounts(f.patch));
  const total = stats.reduce((t, c) => ({ added: t.added + c.added, removed: t.removed + c.removed }), { added: 0, removed: 0 });
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
  const commitCount = data.moreCommits ? `${data.commits.length}+ commits` : plural(data.commits.length, "commit");
  summary.replaceChildren(`${commitCount} · ${plural(files.length, "file")} `, counts(total));

  // ---- Side: the commits in the range, then the changed files as a tree ----
  const commitList = el("ol", "diff-commit-list");
  for (const c of data.commits) {
    const li = el("li", c.isMerge ? "merge" : "");
    li.title = `${c.hash}\n${c.authorName}\n${new Date(c.date).toLocaleString()}`;
    const icon = el("span", "icon");
    icon.innerHTML = c.isMerge ? icons.gitMerge : icons.gitCommit;
    li.append(icon, el("span", "subject", c.subject), el("code", "", c.shortHash));
    commitList.append(li);
  }
  const fileList = el("ul", "diff-file-list");
  const sections = new Map<FileDiff, HTMLElement>();
  const rows = new Map<FileDiff, HTMLElement>();
  for (const row of fileTreeRows(files)) {
    const li = el("li");
    li.style.paddingLeft = `${8 + row.depth * 12}px`;
    if (row.file === undefined) {
      li.className = "dir";
      const icon = el("span", "icon");
      icon.innerHTML = icons.folder;
      li.append(icon, el("span", "name", row.name));
    } else {
      const f = row.file;
      li.className = "file";
      li.title = f.previousPath ? `${f.previousPath} → ${f.path}` : f.path;
      li.append(statusBadge(f), el("span", "name", f.path.split("/").pop()));
      li.onclick = () => {
        sections.get(f)!.scrollIntoView({ block: "start" });
        rows.forEach((r) => r.classList.toggle("selected", r === li));
      };
      rows.set(f, li);
    }
    fileList.append(li);
  }
  const heading = (text: string) => el("h3", "diff-side-heading", text);
  side.append(heading(commitCount), commitList, heading(plural(files.length, "file")), fileList);

  // ---- Main: one section per file ----
  const unfolded = new Set<FileDiff>();
  const render = (f: FileDiff, body: HTMLElement) => {
    body.innerHTML = renderPatch(f, { split: split.classList.contains("on"), wrap: wrapBox.checked });
  };
  const bodies = new Map<FileDiff, HTMLElement>();
  const renderAll = () => bodies.forEach((body, f) => unfolded.has(f) && render(f, body));
  files.forEach((f, i) => {
    const section = el("section", "diff-file");
    const header = el("header", "diff-file-header");
    const name = el("span", "path");
    name.append(...(f.previousPath ? [el("span", "previous", f.previousPath), " → "] : []), f.path);
    header.append(statusBadge(f), name, counts(stats[i]));
    const body = el("div", "diff-file-body");
    const lines = stats[i].added + stats[i].removed;
    if (lines > LARGE_FILE_LINES) {
      const show = el("button", "", `Show ${lines.toLocaleString()} changed lines`);
      show.onclick = () => {
        unfolded.add(f);
        render(f, body);
      };
      body.append(show);
    } else unfolded.add(f);
    bodies.set(f, body);
    section.append(header, body);
    sections.set(f, section);
    main.append(section);
  });
  if (!files.length) main.append(el("p", "muted diff-empty", "No changes between these commits."));

  // ---- Unified / split, wrap: remembered for the next diff window ----
  const setMode = (isSplit: boolean) => {
    split.classList.toggle("on", isSplit);
    unified.classList.toggle("on", !isSplit);
  };
  setMode(stored(MODE_KEY));
  wrapBox.checked = stored(WRAP_KEY);
  unified.onclick = split.onclick = (ev) => {
    const isSplit = ev.currentTarget === split;
    setMode(isSplit);
    store(MODE_KEY, isSplit);
    renderAll();
  };
  wrapBox.onchange = () => {
    store(WRAP_KEY, wrapBox.checked);
    renderAll();
  };
  renderAll();
}
