import { beforeEach, describe, expect, it, vi } from "vitest";
import { flush, invokeRouter } from "./testing/dom";

const tauri = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: tauri.invoke }));

import { LARGE_FILE_LINES, lineCounts, mountDiffView } from "./diffView";

const commit = (n: number, extra: Record<string, unknown> = {}) => ({
  hash: `hash${n}`,
  shortHash: `h${n}`,
  authorName: "Ada",
  date: "2026-01-10T11:59:30Z",
  subject: `Commit ${n}`,
  isMerge: false,
  ...extra,
});

const file = (path: string, extra: Record<string, unknown> = {}) => ({
  path,
  previousPath: null,
  status: "modified",
  binary: false,
  patch: "@@ -1,2 +1,2 @@\n keep\n-old\n+new",
  ...extra,
});

const range = (extra: Record<string, unknown> = {}) => ({
  commits: [commit(1, { isMerge: true, subject: "Merge feature" }), commit(2)],
  moreCommits: false,
  files: [
    file("z.txt"),
    file("infra/net/main.tf", { status: "added", patch: "@@ -0,0 +1,2 @@\n+a\n+b" }),
    file("infra/net/new.tf", { status: "renamed", previousPath: "infra/net/old.tf", patch: "" }),
    file("logo.png", { status: "deleted", binary: true, patch: "" }),
  ],
  ...extra,
});

let calls: Record<string, unknown>[];
async function mount(data: unknown = range(), from: string | null = "aaaaaaaa11") {
  calls = [];
  tauri.invoke.mockImplementation(
    invokeRouter({
      git_range_diff: (args) => {
        calls.push(args!);
        if (data instanceof Error) throw data.message;
        return data;
      },
    }),
  );
  await mountDiffView(document.body, { from, to: "bbbbbbbb22" });
  await flush();
}

const $ = <T extends HTMLElement = HTMLElement>(sel: string) => document.querySelector<T>(sel)!;
const $$ = (sel: string) => [...document.querySelectorAll<HTMLElement>(sel)];
const text = (sel: string) => $$(sel).map((e) => e.textContent);

beforeEach(() => {
  tauri.invoke.mockReset();
  localStorage.clear();
  document.body.replaceChildren();
  Element.prototype.scrollIntoView = vi.fn();
});

describe("lineCounts", () => {
  it("counts added and removed lines, not hunk headers or notes", () => {
    expect(lineCounts("@@ -1,3 +1,3 @@\n a\n-b\n+c\n+d\n\\ No newline at end of file")).toEqual({ added: 2, removed: 1 });
    expect(lineCounts("")).toEqual({ added: 0, removed: 0 });
  });
});

describe("diff view", () => {
  it("asks for the range and summarizes it", async () => {
    await mount();
    expect(calls).toEqual([{ from: "aaaaaaaa11", to: "bbbbbbbb22" }]);
    expect($(".diff-range").textContent).toBe("aaaaaaa → bbbbbbb");
    expect($(".diff-toolbar .hint").textContent).toBe("2 commits · 4 files +3−1");
    expect(text(".diff-side-heading")).toEqual(["2 commits", "4 files"]);
  });

  it("lists the range's commits, merges marked", async () => {
    await mount();
    const items = $$(".diff-commit-list li");
    expect(items.map((li) => li.querySelector(".subject")!.textContent)).toEqual(["Merge feature", "Commit 2"]);
    expect(items.map((li) => li.className)).toEqual(["merge", ""]);
    expect(items[0].title).toMatch(/^hash1\nAda\n/);
    expect(items[0].querySelector("code")!.textContent).toBe("h1");
  });

  it("shows changed files as a tree, folders first, and jumps to one on click", async () => {
    await mount();
    const rows = $$(".diff-file-list li");
    expect(rows.map((r) => [r.className, r.querySelector(".name")!.textContent, r.style.paddingLeft])).toEqual([
      ["dir", "infra/net", "8px"],
      ["file", "main.tf", "20px"],
      ["file", "new.tf", "20px"],
      ["file", "logo.png", "8px"],
      ["file", "z.txt", "8px"],
    ]);
    expect(rows.map((r) => r.querySelector(".diff-status")?.textContent)).toEqual([undefined, "A", "R", "D", "M"]);
    expect(rows[2].title).toBe("infra/net/old.tf → infra/net/new.tf");
    expect(rows[1].title).toBe("infra/net/main.tf");

    rows[2].click();
    const sections = $$(".diff-file");
    expect(sections[1].scrollIntoView).toHaveBeenCalledWith({ block: "start" });
    expect(rows.map((r) => r.classList.contains("selected"))).toEqual([false, false, true, false, false]);
    rows[4].click();
    expect(rows.map((r) => r.classList.contains("selected"))).toEqual([false, false, false, false, true]);
  });

  it("renders each file's diff in tree order, with Hunkwork", async () => {
    await mount();
    expect(text(".diff-file-header .path")).toEqual([
      "infra/net/main.tf",
      "infra/net/old.tf → infra/net/new.tf",
      "logo.png",
      "z.txt",
    ]);
    expect(text(".diff-file-header .diff-counts")).toEqual(["+2−0", "+0−0", "+0−0", "+1−1"]);
    const bodies = $$(".diff-file-body");
    expect(bodies[0].querySelector(".patch.unified")).not.toBeNull();
    expect(bodies[0].querySelectorAll(".diff-row.added")).toHaveLength(2);
    expect(bodies[1].textContent).toBe("This file has no text changes.");
    expect(bodies[2].textContent).toBe("Binary file.");
    expect(bodies[3].querySelector(".diff-row.removed")!.textContent).toContain("old");
  });

  it("switches between unified and split, and wrapping, remembering both", async () => {
    await mount();
    const [unified, split] = $$(".segmented button") as HTMLButtonElement[];
    const wrap = $<HTMLInputElement>(".diff-wrap input");
    expect([unified.className, split.className, wrap.checked]).toEqual(["on", "", false]);

    split.click();
    expect([unified.className, split.className]).toEqual(["", "on"]);
    expect($$(".patch.split")).toHaveLength(2);
    wrap.checked = true;
    wrap.dispatchEvent(new Event("change"));
    expect($$(".patch.split.wrap")).toHaveLength(2);
    expect([localStorage.getItem("gestalt.diff.split"), localStorage.getItem("gestalt.diff.wrap")]).toEqual(["1", "1"]);

    // The next window starts that way.
    await mount();
    expect($$(".patch.split.wrap")).toHaveLength(2);
    ($$(".segmented button")[0] as HTMLButtonElement).click();
    expect($$(".patch.unified.wrap")).toHaveLength(2);
    expect(localStorage.getItem("gestalt.diff.split")).toBe("0");
  });

  it("works without storage", async () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("denied");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("denied");
    });
    await mount();
    ($$(".segmented button")[1] as HTMLButtonElement).click();
    expect($$(".patch.split")).toHaveLength(2);
  });

  it("folds large files until asked", async () => {
    const big = "@@ -1 +1 @@\n" + "+x\n".repeat(LARGE_FILE_LINES + 1);
    await mount(range({ files: [file("big.txt", { patch: big }), file("small.txt")] }));
    const [bigBody, smallBody] = $$(".diff-file-body");
    const show = bigBody.querySelector("button")!;
    expect(show.textContent).toBe(`Show ${(LARGE_FILE_LINES + 1).toLocaleString()} changed lines`);
    expect(bigBody.querySelector(".patch")).toBeNull();
    expect(smallBody.querySelector(".patch")).not.toBeNull();

    // Switching modes leaves it folded; unfolding renders it in the current mode.
    ($$(".segmented button")[1] as HTMLButtonElement).click();
    expect(bigBody.querySelector(".patch")).toBeNull();
    show.click();
    expect(bigBody.querySelector(".patch.split")).not.toBeNull();
    ($$(".segmented button")[0] as HTMLButtonElement).click();
    expect(bigBody.querySelector(".patch.unified")).not.toBeNull();
  });

  it("handles a first commit, singular counts, long ranges and no changes", async () => {
    await mount(range({ commits: [commit(1)], files: [file("a")] }), null);
    expect(calls).toEqual([{ from: null, to: "bbbbbbbb22" }]);
    expect($(".diff-range").textContent).toBe("bbbbbbb");
    expect($(".diff-toolbar .hint").textContent).toBe("1 commit · 1 file +1−1");

    await mount(range({ commits: [commit(1), commit(2)], moreCommits: true, files: [] }));
    expect($(".diff-toolbar .hint").textContent).toBe("2+ commits · 0 files +0−0");
    expect($(".diff-empty").textContent).toBe("No changes between these commits.");
  });

  it("shows why the diff couldn't be made", async () => {
    await mount(new Error("bad revision"));
    expect($(".diff-toolbar .hint").textContent).toBe("");
    expect($(".diff-main .notice.error").textContent).toBe("bad revision");
    expect($(".diff-file-list")).toBeNull();
  });
});
