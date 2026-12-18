import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { byId, deferred, flush, invokeRouter, loadIndexHtml } from "./testing/dom";
import { icons } from "./icons";
import type { DirEntry } from "./runs";

// ---- Mocks -------------------------------------------------------------------

interface MenuItemOpts {
  text?: string;
  action?: () => void;
  predefined?: string;
  enabled?: boolean;
  accelerator?: string;
}

const m = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn(),
  windowLabel: "main",
  setTitle: vi.fn(),
  onCloseRequested: vi.fn(),
  menus: [] as { items: MenuItemOpts[]; popup: () => Promise<void> }[],
  writeText: vi.fn(),
  showFiles: vi.fn(),
  ask: vi.fn(),
  message: vi.fn(),
  open: vi.fn(),
  openCloudSettings: vi.fn(),
  openSettings: vi.fn(),
  closeEditorWindows: vi.fn(),
  closeFrontDialog: vi.fn(),
  windowClose: vi.fn(),
  setFocus: vi.fn(),
  openImportDialog: vi.fn(),
  initSystemColors: vi.fn(),
  initSidebar: vi.fn(),
  refreshCommits: vi.fn(),
  refreshUncommitted: vi.fn(),
  resetCommits: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: m.invoke }));
vi.mock("@tauri-apps/api/webviewWindow", () => ({
  getCurrentWebviewWindow: () => ({
    label: m.windowLabel,
    listen: m.listen,
    setTitle: m.setTitle,
    onCloseRequested: m.onCloseRequested,
    close: m.windowClose,
    setFocus: m.setFocus,
  }),
}));
vi.mock("@tauri-apps/api/menu", () => ({
  Menu: {
    new: async (opts: { items: MenuItemOpts[] }) => {
      const menu = { items: opts.items, popup: vi.fn(async () => {}) };
      m.menus.push(menu);
      return menu;
    },
  },
  MenuItem: { new: async (opts: MenuItemOpts) => ({ ...opts }) },
  PredefinedMenuItem: { new: async (opts: { item: string }) => ({ predefined: opts.item }) },
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ ask: m.ask, message: m.message, open: m.open }));
vi.mock("@tauri-apps/plugin-clipboard-manager", () => ({ writeText: m.writeText }));
vi.mock("./cloudSettings", async (actual) => ({
  ...(await actual<typeof import("./cloudSettings")>()),
  openCloudSettings: m.openCloudSettings,
}));
vi.mock("./settings", () => ({ openSettings: m.openSettings }));
vi.mock("./windows", () => ({
  closeEditorWindows: m.closeEditorWindows,
  closeFrontDialog: m.closeFrontDialog,
  PLAN_EVENT: "editor://plan",
}));
vi.mock("./importDialog", () => ({ openImportDialog: m.openImportDialog }));
vi.mock("./systemColors", () => ({ initSystemColors: m.initSystemColors }));
vi.mock("./sidebar", () => ({
  initSidebar: m.initSidebar,
  refreshCommits: m.refreshCommits,
  refreshUncommitted: m.refreshUncommitted,
  resetCommits: m.resetCommits,
  showFiles: m.showFiles,
}));

// ---- Fixtures ----------------------------------------------------------------

type Handler = (args?: Record<string, unknown>) => unknown;

const dir = (path: string, extra: Partial<DirEntry> = {}): DirEntry => ({
  name: path.split("/").pop()!,
  path,
  isDir: true,
  hasChildren: true,
  isModule: false,
  isSymlink: false,
  ...extra,
});
const file = (path: string, extra: Partial<DirEntry> = {}): DirEntry => dir(path, { isDir: false, hasChildren: false, ...extra });

/** A small infra repo: list_dir results by folder. */
const fs: Record<string, DirEntry[]> = {
  "/repo": [
    dir("/repo/envs"),
    dir("/repo/empty", { hasChildren: false }),
    dir("/repo/broken"),
    file("/repo/README.md"),
  ],
  "/repo/envs": [dir("/repo/envs/prod", { isModule: true }), file("/repo/envs/common.tfvars")],
  "/repo/envs/prod": [
    dir("/repo/envs/prod/shared", { isSymlink: true }),
    file("/repo/envs/prod/main.tf"),
    file("/repo/envs/prod/prod.tfvars"),
    file("/repo/envs/prod/providers.tf", { isSymlink: true }),
  ],
  "/repo/envs/prod/shared": [file("/repo/envs/prod/shared/locals.tf")],
};

const PLAN_LINE = "Plan: 2 to add, 0 to change, 0 to destroy.";

let handlers: Record<string, Handler>;
const listeners = new Map<string, (e: { payload: unknown }) => void>();
let docListeners: [string, EventListenerOrEventListenerObject][] = [];
let closeRequested: ((e: { preventDefault: () => void }) => Promise<void>) | undefined;

function emit(event: string, payload: unknown = {}) {
  listeners.get(event)!({ payload });
}

interface BootOptions {
  handlers?: Record<string, Handler>;
  userAgent?: string;
  lastRoot?: string;
  beforeImport?: () => void;
}

/** Load index.html and import main.ts fresh, as the app does at startup. */
async function boot(opts: BootOptions = {}) {
  handlers = {
    shell_env_status: () => ({ shell: "/bin/zsh", varCount: 42, error: null }),
    tofu_version: () => "OpenTofu v1.8.0",
    initial_root: () => null,
    open_root: (a) => dir(a!.path as string, { name: a!.path as string }),
    list_dir: (a) => {
      if (a!.path === "/repo/broken") throw new Error("permission denied");
      return fs[a!.path as string] ?? [];
    },
    run_plan: () => 1,
    cloud_folders: () => ({}),
    file_icon: () => null,
    ...opts.handlers,
  };
  m.invoke.mockImplementation(invokeRouter(new Proxy({}, { get: (_, k: string) => handlers[k] })));
  if (opts.userAgent) vi.spyOn(navigator, "userAgent", "get").mockReturnValue(opts.userAgent);
  if (opts.lastRoot) localStorage.setItem("gestalt.lastRoot", opts.lastRoot);
  opts.beforeImport?.();
  await import("./main");
  await flush();
}

/** Boot with /repo open. */
const bootRepo = (opts: BootOptions = {}) => boot({ lastRoot: "/repo", ...opts });

/** The Plan / Apply callbacks main.ts gave the sidebar (latest instance). */
const plan = (d: string) => (m.initSidebar.mock.lastCall![0] as (d: string) => void)(d);
const applyPlan = (d: string) => (m.initSidebar.mock.lastCall![1] as (d: string) => void)(d);

/** Markup as the DOM serialises it (e.g. `<path/>` becomes `<path></path>`). */
function html(markup: string) {
  const div = document.createElement("div");
  div.innerHTML = markup;
  return div.innerHTML;
}
const invoked = (cmd: string) => m.invoke.mock.calls.filter(([c]) => c === cmd).map(([, a]) => a);

const tabs = () => [...byId("run-tabs").children] as HTMLElement[];
const tabLabels = () => tabs().map((t) => t.querySelector(".run-tab-label")!.textContent);
const selectedTab = () => tabs().findIndex((t) => t.classList.contains("selected"));
const closeButton = (i: number) => tabs()[i].querySelector<HTMLButtonElement>(".run-tab-close")!;
const output = () => byId("run-output");
const status = () => byId("run-status").textContent;

const out = (runId: number, line: string, stream = "stdout") => emit("tofu://output", { runId, stream, line });
const exitEv = (runId: number, extra: Record<string, unknown> = {}) =>
  emit("tofu://exit", {
    runId,
    code: 0,
    success: true,
    cancelled: false,
    hasChanges: null,
    error: null,
    started: true,
    ...extra,
  });

const row = (label: string) =>
  [...document.querySelectorAll<HTMLElement>("#tree .tree-row")].find((r) => r.querySelector(".label")!.textContent === label)!;
const treeLabels = () => [...document.querySelectorAll("#tree .tree-row")]
  .filter((r) => !r.closest("ul[hidden]"))
  .map((r) => r.querySelector(".label")!.textContent);

function rightClick(el: HTMLElement) {
  const ev = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
  el.dispatchEvent(ev);
  return ev;
}
const lastMenu = () => m.menus[m.menus.length - 1];
const menuTexts = () => lastMenu().items.map((i) => i.text ?? `--${i.predefined}`);
const menuAction = (text: string) => lastMenu().items.find((i) => i.text === text)!.action!();

function key(k: string, mods: KeyboardEventInit = {}) {
  const ev = new KeyboardEvent("keydown", { key: k, cancelable: true, bubbles: true, ...mods });
  document.dispatchEvent(ev);
  return ev;
}

beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  m.menus.length = 0;
  listeners.clear();
  m.listen.mockImplementation(async (event: string, cb: (e: { payload: unknown }) => void) => {
    listeners.set(event, cb);
    return () => {};
  });
  m.openImportDialog.mockResolvedValue(null);
  m.openCloudSettings.mockResolvedValue(false);
  m.windowLabel = "main";
  m.setTitle.mockResolvedValue(undefined);
  closeRequested = undefined;
  m.onCloseRequested.mockImplementation(async (cb: typeof closeRequested) => {
    closeRequested = cb;
    return () => {};
  });
  m.closeEditorWindows.mockResolvedValue(true);
  m.resetCommits.mockResolvedValue(undefined);
  m.refreshCommits.mockResolvedValue(undefined);
  m.refreshUncommitted.mockResolvedValue(undefined);
  localStorage.clear();
  loadIndexHtml();
  // Track document listeners so each fresh main.ts instance can be torn down.
  docListeners = [];
  const add = document.addEventListener.bind(document);
  vi.spyOn(document, "addEventListener").mockImplementation((type: string, l: EventListenerOrEventListenerObject) => {
    docListeners.push([type, l]);
    add(type, l);
  });
});

afterEach(() => {
  for (const [type, l] of docListeners) document.removeEventListener(type, l);
  vi.useRealTimers();
});

// ---- Tests -------------------------------------------------------------------

describe("startup", () => {
  it("fills icons, env status and tofu version, and shows the welcome panel", async () => {
    await boot({
      beforeImport: () => {
        const unknown = document.createElement("span");
        unknown.dataset.icon = "nope";
        unknown.id = "unknown-icon";
        unknown.textContent = "placeholder";
        document.body.append(unknown);
      },
    });
    expect(document.documentElement.dataset.platform).toBe("other");
    expect(document.querySelector("#open-root .icon")!.innerHTML).toBe(html(icons.folderPlus));
    expect(document.querySelector("#refresh-tree .icon")!.innerHTML).toBe(html(icons.refresh));
    expect(byId("unknown-icon").innerHTML).toBe("");

    const env = byId("env-status");
    expect(env.textContent).toBe("env: zsh (42 vars)");
    expect(env.title).toMatch(/login shell \(\/bin\/zsh\)/);
    expect(env.classList.contains("error")).toBe(false);
    expect(byId("tofu-version").textContent).toBe("OpenTofu v1.8.0");

    expect(byId("welcome").hidden).toBe(false);
    expect(byId("workspace").hidden).toBe(true);
    expect(byId("welcome-error").hidden).toBe(true);
    expect(m.initSystemColors).toHaveBeenCalled();
    expect(m.initSidebar).toHaveBeenCalledWith(expect.any(Function), expect.any(Function));
    expect(byId("run-header").hidden).toBe(true);
  });

  it("marks the platform on macOS", async () => {
    await boot({ userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)" });
    expect(document.documentElement.dataset.platform).toBe("mac");
  });

  it("reports env and tofu problems", async () => {
    await boot({
      handlers: {
        shell_env_status: () => ({ shell: null, varCount: 0, error: "zsh: timed out" }),
        tofu_version: () => {
          throw "tofu: not on PATH";
        },
      },
    });
    const env = byId("env-status");
    expect(env.textContent).toBe("shell env not loaded");
    expect(env.title).toBe("zsh: timed out\n\ntofu will run with the app's default environment.");
    expect(env.classList.contains("error")).toBe(true);
    const tofu = byId("tofu-version");
    expect(tofu.textContent).toBe("tofu not found");
    expect(tofu.title).toBe("tofu: not on PATH");
    expect(tofu.classList.contains("error")).toBe(true);
  });

  it("names a generic shell when none is known, and logs a failed env lookup", async () => {
    await boot({ handlers: { shell_env_status: () => ({ shell: null, varCount: 3, error: null }) } });
    expect(byId("env-status").textContent).toBe("env: shell (3 vars)");

    vi.resetModules();
    loadIndexHtml();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await boot({
      handlers: {
        shell_env_status: () => {
          throw "no shell";
        },
      },
    });
    expect(error).toHaveBeenCalledWith("no shell");
    expect(byId("env-status").textContent).toBe("loading env…");
  });

  it("reloads the shell env and re-checks tofu", async () => {
    await boot({ handlers: { tofu_version: () => { throw "missing"; } } });
    const btn = byId<HTMLButtonElement>("env-reload");
    const d = deferred<unknown>();
    handlers.reload_shell_env = () => d.promise;
    handlers.tofu_version = () => "OpenTofu v1.9.0";
    btn.click();
    expect(btn.disabled).toBe(true);
    expect(byId("env-status").textContent).toBe("loading env…");
    d.resolve({ shell: "/usr/local/bin/fish", varCount: 7, error: null });
    await flush();
    expect(btn.disabled).toBe(false);
    expect(byId("env-status").textContent).toBe("env: fish (7 vars)");
    const tofu = byId("tofu-version");
    expect(tofu.textContent).toBe("OpenTofu v1.9.0");
    expect(tofu.title).toBe("");
    expect(tofu.classList.contains("error")).toBe(false);
  });

  it("re-enables Reload env when the reload fails (the error propagates)", async () => {
    await boot();
    handlers.reload_shell_env = () => {
      throw "login shell crashed";
    };
    const btn = byId<HTMLButtonElement>("env-reload");
    await expect((btn.onclick as () => Promise<void>)()).rejects.toBe("login shell crashed");
    expect(btn.disabled).toBe(false);
    // Known gap: the status keeps saying it's loading.
    expect(byId("env-status").textContent).toBe("loading env…");
  });
});

describe("opening a folder", () => {
  it("opens the configured root (command line / GESTALT_ROOT)", async () => {
    await boot({ lastRoot: "/old", handlers: { initial_root: () => ({ path: "/repo", source: "GESTALT_ROOT" }) } });
    expect(invoked("open_root")).toEqual([{ path: "/repo" }]);
    expect(byId("root-path").textContent).toBe("/repo");
    expect(byId("root-path").title).toBe("Opened from GESTALT_ROOT");
    expect(localStorage.getItem("gestalt.lastRoot")).toBe("/repo");
    expect(m.resetCommits).toHaveBeenCalledWith("/repo");
    expect(m.setTitle).toHaveBeenCalledWith("repo — Gestalt");
    expect(byId("window-title").textContent).toBe("repo");
    expect(byId("welcome").hidden).toBe(true);
    expect(byId("workspace").hidden).toBe(false);
    expect(byId<HTMLButtonElement>("refresh-tree").disabled).toBe(false);
  });

  it("falls back to the last folder when the configured root can't be read", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await boot({
      lastRoot: "/repo",
      handlers: {
        initial_root: () => {
          throw "bad args";
        },
      },
    });
    expect(error).toHaveBeenCalledWith("bad args");
    expect(invoked("open_root")).toEqual([{ path: "/repo" }]);
    expect(byId("root-path").title).toBe("");
  });

  it("shows the welcome panel when storage is unavailable", async () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("denied");
    });
    await boot();
    expect(byId("welcome").hidden).toBe(false);
    expect(invoked("open_root")).toEqual([]);
  });

  it("still opens a folder when it can't be remembered", async () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("denied");
    });
    await boot({ handlers: { initial_root: () => ({ path: "/repo", source: "cli" }) } });
    expect(byId("root-path").textContent).toBe("/repo");
    expect(byId("workspace").hidden).toBe(false);
  });

  it("picks a folder from the toolbar or the welcome button", async () => {
    await boot();
    m.open.mockResolvedValueOnce(null);
    byId("welcome-open").click();
    await flush();
    expect(m.open).toHaveBeenCalledWith({
      directory: true,
      multiple: false,
      title: "Open infrastructure folder",
      defaultPath: undefined,
    });
    expect(invoked("open_root")).toEqual([]);

    m.open.mockResolvedValueOnce("/repo");
    byId("open-root").click();
    await flush();
    expect(invoked("open_root")).toEqual([{ path: "/repo" }]);

    m.open.mockResolvedValueOnce(["/a", "/b"]);
    byId("open-root").click();
    await flush();
    expect(m.open).toHaveBeenLastCalledWith(expect.objectContaining({ defaultPath: "/repo" }));
    expect(invoked("open_root")).toHaveLength(1);
    expect(m.open).toHaveBeenCalledTimes(3);
  });

  it("opens the folder File › Open… picked for it", async () => {
    await boot();
    expect(byId("welcome").hidden).toBe(false);
    emit("menu://open-folder", "/picked");
    await flush();
    expect(invoked("open_root")).toEqual([{ path: "/picked" }]);
    expect(byId("root-path").textContent).toBe("/picked");
    expect(byId("workspace").hidden).toBe(false);
  });

  it("shows why a folder couldn't be opened", async () => {
    await boot({
      lastRoot: "/gone",
      handlers: {
        open_root: () => {
          throw "No such file or directory";
        },
      },
    });
    expect(byId("welcome").hidden).toBe(false);
    expect(byId("welcome-error").hidden).toBe(false);
    expect(byId("welcome-error").textContent).toBe("Could not open /gone: No such file or directory");
    expect(byId("tree").children).toHaveLength(0);
    expect(byId<HTMLButtonElement>("refresh-tree").disabled).toBe(false);
  });

  it("only applies the latest of overlapping tree builds", async () => {
    await bootRepo();
    const btn = byId<HTMLButtonElement>("refresh-tree");
    const first = deferred<DirEntry>();
    const second = deferred<DirEntry>();
    const pending = [first, second];
    handlers.open_root = () => pending.shift()!.promise;

    // The button is disabled while building, but ⌘R still gets through.
    btn.click();
    key("F5");
    expect(btn.disabled).toBe(true);
    second.resolve(dir("/repo", { name: "second", hasChildren: false }));
    await flush();
    expect(btn.disabled).toBe(false);
    first.resolve(dir("/repo", { name: "first", hasChildren: false }));
    await flush();
    expect(treeLabels()).toEqual(["second"]);

    // A stale failure is ignored too, and doesn't re-enable the button early.
    const third = deferred<DirEntry>();
    const fourth = deferred<DirEntry>();
    pending.push(third, fourth);
    key("F5");
    key("F5");
    third.reject("stale");
    await flush();
    expect(btn.disabled).toBe(true);
    expect(byId("welcome").hidden).toBe(true);
    fourth.resolve(dir("/repo", { name: "fourth", hasChildren: false }));
    await flush();
    expect(treeLabels()).toEqual(["fourth"]);
    expect(btn.disabled).toBe(false);
  });

  it("refreshes on ⌘R / Ctrl+R / F5 and the Refresh button", async () => {
    await bootRepo();
    byId("refresh-tree").click();
    expect(key("F5").defaultPrevented).toBe(true);
    key("r", { ctrlKey: true });
    key("R", { metaKey: true });
    expect(key("r").defaultPrevented).toBe(false);
    await flush();
    expect(invoked("open_root")).toHaveLength(5);
    expect(m.refreshCommits).toHaveBeenCalledTimes(4);
  });

  it("doesn't build a tree before a folder is open", async () => {
    await boot();
    key("F5");
    await flush();
    expect(invoked("open_root")).toEqual([]);
    expect(m.refreshCommits).toHaveBeenCalledTimes(1);
  });
});

describe("folder tree", () => {
  it("shows the root expanded with folder and file rows", async () => {
    await bootRepo();
    expect(treeLabels()).toEqual(["/repo", "envs", "empty", "broken", "README.md"]);
    const root = row("/repo");
    expect(root.querySelector(".caret")!.textContent).toBe("▾");
    expect(root.querySelector(".icon")!.innerHTML).toBe(html(icons.folderOpen));
    expect(root.style.paddingLeft).toBe("6px");

    const envs = row("envs");
    expect(envs.className).toBe("tree-row folder");
    expect(envs.querySelector(".caret")!.textContent).toBe("▸");
    expect(envs.querySelector(".icon")!.innerHTML).toBe(html(icons.folder));
    expect(envs.querySelector(".badge")).toBeNull();
    expect(envs.style.paddingLeft).toBe("20px");
    expect(row("empty").querySelector(".caret")!.textContent).toBe("");

    const readme = row("README.md");
    expect(readme.className).toBe("tree-row file file-text");
    expect(readme.title).toBe("/repo/README.md\nDouble-click to edit");
    expect(readme.querySelector(".icon")!.innerHTML).toBe(html(icons.fileText));
  });

  it("expands and collapses folders, loading children once", async () => {
    await bootRepo();
    row("envs").click();
    await flush();
    expect(treeLabels()).toEqual(["/repo", "envs", "prod", "common.tfvars", "empty", "broken", "README.md"]);
    expect(row("envs").classList.contains("selected")).toBe(true);
    expect(row("envs").querySelector(".caret")!.textContent).toBe("▾");

    const prod = row("prod");
    expect(prod.className).toBe("tree-row folder module");
    expect(prod.querySelector(".badge")!.textContent).toBe("tf");
    prod.click();
    await flush();
    expect(row("main.tf").className).toBe("tree-row file file-tofu");
    expect(row("prod.tfvars").className).toBe("tree-row file file-vars");
    expect(row("prod.tfvars").style.paddingLeft).toBe("48px");
    expect(row("prod.tfvars").title).toBe("/repo/envs/prod/prod.tfvars\nDouble-click to edit");

    const listCalls = invoked("list_dir").length;
    row("envs").click();
    await flush();
    expect(treeLabels()).toEqual(["/repo", "envs", "empty", "broken", "README.md"]);
    expect(row("envs").querySelector(".icon")!.innerHTML).toBe(html(icons.folder));
    row("envs").click();
    await flush();
    expect(treeLabels()).toContain("prod");
    expect(invoked("list_dir")).toHaveLength(listCalls);
  });

  it("selects a childless folder or a file without expanding", async () => {
    await bootRepo();
    row("empty").click();
    await flush();
    expect(row("empty").classList.contains("selected")).toBe(true);
    expect(invoked("list_dir")).not.toContainEqual({ path: "/repo/empty" });
    row("README.md").click();
    expect(row("README.md").classList.contains("selected")).toBe(true);
    expect(document.querySelectorAll(".tree-row.selected")).toHaveLength(1);
  });

  it("logs a folder that can't be listed and leaves it closed", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await bootRepo();
    row("broken").click();
    await flush();
    expect(error).toHaveBeenCalledWith(new Error("permission denied"));
    expect(row("broken").querySelector(".caret")!.textContent).toBe("▸");
  });

  it("keeps expansion and selection across refreshes, dropping vanished folders", async () => {
    await bootRepo();
    row("envs").click();
    await flush();
    row("prod").click();
    await flush();
    row("main.tf").click();

    // envs/prod becomes unreadable: it's collapsed (and forgotten) on refresh.
    const realList = handlers.list_dir;
    handlers.list_dir = (a) => {
      if (a!.path === "/repo/envs/prod") throw new Error("gone");
      return realList(a);
    };
    byId("refresh-tree").click();
    await flush();
    expect(treeLabels()).toEqual(["/repo", "envs", "prod", "common.tfvars", "empty", "broken", "README.md"]);
    expect(row("prod").querySelector(".caret")!.textContent).toBe("▸");

    handlers.list_dir = realList;
    byId("refresh-tree").click();
    await flush();
    expect(treeLabels()).not.toContain("main.tf");

    // Selection survives a rebuild.
    row("prod").click();
    await flush();
    row("main.tf").click();
    byId("refresh-tree").click();
    await flush();
    expect(row("main.tf").classList.contains("selected")).toBe(true);
    row("envs").click();
    byId("refresh-tree").click();
    await flush();
    expect(row("envs").classList.contains("selected")).toBe(true);
  });

  it("builds a root that isn't a folder as a plain row", async () => {
    await bootRepo({ handlers: { open_root: () => file("/repo") } });
    expect(treeLabels()).toEqual(["repo"]);
    expect(row("repo").classList.contains("folder")).toBe(true);
  });

  it("marks folders that have cloud settings of their own", async () => {
    await bootRepo({
      handlers: { cloud_folders: () => ({ "/repo/envs": { shared: { "aws.profile": "dev", "gcp.project": "p-1" }, workspace: {} } }) },
    });
    const logos = [...row("envs").querySelectorAll<HTMLElement>(".cloud-logo")];
    expect(logos.map((b) => b.className)).toEqual(["cloud-logo aws", "cloud-logo gcp"]);
    expect(logos[0].querySelector("svg")).not.toBeNull();
    expect(logos[0].title).toBe("AWS profile: dev\nApplies here and to all subfolders.");
    expect(row("empty").querySelector(".badge, .cloud-logo")).toBeNull();
  });

  it("builds the tree without badges when cloud settings can't be read", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await bootRepo({
      handlers: {
        cloud_folders: () => {
          throw "unreadable";
        },
      },
    });
    expect(error).toHaveBeenCalledWith("unreadable");
    expect(treeLabels()).toContain("envs");
    expect(document.querySelector(".tree .cloud-logo")).toBeNull();
  });

  it("opens any other file in its own editor window on double-click", async () => {
    await bootRepo({ handlers: { open_file_editor: () => undefined } });
    row("README.md").dispatchEvent(new MouseEvent("dblclick"));
    await flush();
    expect(invoked("open_file_editor")).toEqual([{ path: "/repo/README.md" }]);
    expect(m.message).not.toHaveBeenCalled();
  });

  it("reports a file that can't be opened", async () => {
    await bootRepo({
      handlers: {
        open_file_editor: () => {
          throw "/repo/README.md is not a file inside /repo";
        },
      },
    });
    row("README.md").dispatchEvent(new MouseEvent("dblclick"));
    await flush();
    expect(m.message).toHaveBeenCalledWith("/repo/README.md is not a file inside /repo", { title: "Can't open file", kind: "error" });
  });

  it("closes the front dialog on ⌘W, else the window", async () => {
    await bootRepo();
    m.closeFrontDialog.mockReturnValueOnce(true);
    emit("menu://close");
    expect(m.windowClose).not.toHaveBeenCalled();
    m.closeFrontDialog.mockReturnValueOnce(false);
    emit("menu://close");
    expect(m.windowClose).toHaveBeenCalledTimes(1);
  });

  it("closes the selected run tab on ⌘W / Ctrl+W before the window", async () => {
    let id = 1;
    await bootRepo({ handlers: { run_plan: () => id++ } });
    plan("/repo/envs/prod");
    await flush();
    plan("/repo/envs");
    await flush();
    // A dialog in front goes first.
    m.closeFrontDialog.mockReturnValueOnce(true);
    emit("menu://close");
    expect(tabLabels()).toEqual(["plan · envs/prod", "plan · envs"]);
    // A running tab stays (Cancel it first), and so does the window.
    emit("menu://close");
    expect(tabLabels()).toEqual(["plan · envs/prod", "plan · envs"]);
    expect(m.windowClose).not.toHaveBeenCalled();
    exitEv(1);
    exitEv(2);
    emit("menu://close");
    expect(tabLabels()).toEqual(["plan · envs/prod"]);
    expect(selectedTab()).toBe(0);
    emit("menu://close");
    expect(tabLabels()).toEqual([]);
    expect(m.windowClose).not.toHaveBeenCalled();
    // No tabs left: the window.
    emit("menu://close");
    expect(m.windowClose).toHaveBeenCalledTimes(1);
  });

  it("keeps the window open if one of its editor windows won't close", async () => {
    m.windowLabel = "workspace-2";
    await bootRepo();
    const ev = { preventDefault: vi.fn() };
    await closeRequested!(ev);
    expect(m.closeEditorWindows).toHaveBeenLastCalledWith("workspace-2");
    expect(ev.preventDefault).not.toHaveBeenCalled();
    m.closeEditorWindows.mockResolvedValueOnce(false);
    await closeRequested!(ev);
    expect(ev.preventDefault).toHaveBeenCalledTimes(1);
  });

  it("plans for a file editor window, coming forward to show it", async () => {
    await bootRepo({ handlers: { run_plan: () => 7 } });
    emit("editor://plan", { dir: "/repo/envs/prod" });
    await flush();
    expect(invoked("run_plan")).toEqual([{ dir: "/repo/envs/prod" }]);
    expect(m.setFocus).toHaveBeenCalledTimes(1);
    expect(byId("run-title").textContent).toBe("tofu plan — /repo/envs/prod");
  });

  it("marks symlinked files and folders", async () => {
    await bootRepo();
    row("envs").click();
    await flush();
    row("prod").click();
    await flush();
    const badge = row("providers.tf").querySelector(".icon .link-badge")!;
    expect(badge.innerHTML).toBe(html(icons.linkArrow));
    expect((badge as HTMLElement).title).toBe("Symbolic link: changes affect everywhere it's linked from");
    expect(row("shared").querySelector(".icon .link-badge")).not.toBeNull();
    // Opening a symlinked folder swaps its glyph but keeps the arrow.
    row("shared").click();
    await flush();
    const icon = row("shared").querySelector(".icon")!;
    expect(icon.firstElementChild!.outerHTML).toBe(html(icons.folderOpen));
    expect(icon.querySelector(".link-badge")).not.toBeNull();
    expect(row("main.tf").querySelector(".link-badge")).toBeNull();
    expect(row("prod").querySelector(".link-badge")).toBeNull();
  });

  it("shows the system's icon for non-OpenTofu files, once per type", async () => {
    const url = (p: string) => `data:image/png;base64,${btoa(p)}`;
    await bootRepo({
      handlers: {
        list_dir: (a) =>
          a!.path === "/repo"
            ? [
                file("/repo/README.md"),
                file("/repo/NOTES.MD"),
                file("/repo/main.tf"),
                file("/repo/dev.tfvars"),
                file("/repo/Makefile"),
                file("/repo/linked.md", { isSymlink: true }),
                file("/repo/gone.sh"),
              ]
            : [],
        file_icon: (a) => {
          const path = a!.path as string;
          if (path.endsWith(".sh")) throw new Error("no icon");
          return url(path);
        },
      },
    });
    await flush();
    const img = (name: string) => row(name).querySelector<HTMLImageElement>(".icon img.os-icon");
    // One lookup per extension (case-insensitive), by name when there is
    // none, and each symlink on its own; none for OpenTofu files.
    expect(invoked("file_icon")).toEqual([
      { path: "/repo/README.md" },
      { path: "/repo/Makefile" },
      { path: "/repo/linked.md" },
      { path: "/repo/gone.sh" },
    ]);
    expect(img("README.md")!.src).toBe(url("/repo/README.md"));
    expect(img("NOTES.MD")!.src).toBe(url("/repo/README.md"));
    expect(img("Makefile")!.src).toBe(url("/repo/Makefile"));
    expect(img("linked.md")!.src).toBe(url("/repo/linked.md"));
    // The symlink arrow stays over the system icon.
    expect(row("linked.md").querySelector(".icon .link-badge")).not.toBeNull();
    // No icon to be had: keep our own.
    expect(img("gone.sh")).toBeNull();
    expect(row("gone.sh").querySelector(".icon")!.innerHTML).toBe(html(icons.fileText));
    expect(img("main.tf")).toBeNull();
    expect(row("main.tf").querySelector(".icon")!.innerHTML).toBe(html(icons.fileCode));
    expect(img("dev.tfvars")).toBeNull();
  });

  it("opens Settings from the app menu", async () => {
    await bootRepo();
    emit("menu://settings");
    expect(m.openSettings).toHaveBeenCalledTimes(1);
  });
});

describe("context menus", () => {
  it("offers tofu commands for module folders and settings for any folder", async () => {
    await bootRepo();
    row("envs").click();
    await flush();
    const ev = rightClick(row("prod"));
    await flush();
    expect(ev.defaultPrevented).toBe(true);
    expect(row("prod").classList.contains("selected")).toBe(true);
    expect(menuTexts()).toEqual([
      "Import…",
      "Plan",
      "Apply…",
      "Fix State Digest…",
      "Unlock State…",
      "--Separator",
      "Plan All Below…",
      "--Separator",
      "Cloud Settings…",
      "Clean .terraform Caches…",
      "--Separator",
      "Open in Terminal",
      "--Separator",
      "Copy Path",
      "Copy Relative Path",
      "--Separator",
      'Move "prod" to Trash…',
    ]);
    expect(lastMenu().popup).toHaveBeenCalled();

    rightClick(row("envs"));
    await flush();
    expect(menuTexts()).toEqual([
      "Plan All Below…",
      "--Separator",
      "Cloud Settings…",
      "Clean .terraform Caches…",
      "--Separator",
      "Open in Terminal",
      "--Separator",
      "Copy Path",
      "Copy Relative Path",
      "--Separator",
      'Move "envs" to Trash…',
    ]);

    // The opened folder itself can't be trashed from here, nor have a cloud account.
    rightClick(row("/repo"));
    await flush();
    expect(menuTexts()).toEqual([
      "Plan All Below…",
      "--Separator",
      "Clean .terraform Caches…",
      "--Separator",
      "Open in Terminal",
      "--Separator",
      "Copy Path",
      "Copy Relative Path",
    ]);
  });

  it("offers a file's folder menu when right-clicking a file", async () => {
    await bootRepo();
    row("envs").click();
    await flush();
    row("prod").click();
    await flush();
    rightClick(row("main.tf"));
    await flush();
    expect(row("main.tf").classList.contains("selected")).toBe(true);
    expect(menuTexts()).toContain("Plan");
    menuAction("Plan");
    await flush();
    expect(invoked("run_plan")).toEqual([{ dir: "/repo/envs/prod" }]);

    rightClick(row("README.md"));
    await flush();
    expect(menuTexts()).toEqual([
      "Open",
      "--Separator",
      "Clean .terraform Caches…",
      "--Separator",
      "Open in Terminal",
      "--Separator",
      "Copy Path",
      "Copy Relative Path",
      "--Separator",
      'Move "README.md" to Trash…',
    ]);
    rightClick(row("envs"));
    await flush();
    menuAction("Cloud Settings…");
    const [dir, shown, rel] = m.openCloudSettings.mock.lastCall!;
    expect([dir, shown, rel("/repo/envs/prod")]).toEqual(["/repo/envs", "envs", "envs/prod"]);
  });

  it("moves a file to the Trash after asking, then refreshes", async () => {
    await bootRepo({ handlers: { move_to_trash: () => undefined } });
    row("README.md").click();
    rightClick(row("README.md"));
    await flush();

    m.ask.mockResolvedValueOnce(false);
    menuAction('Move "README.md" to Trash…');
    await flush();
    expect(m.ask).toHaveBeenCalledWith('Move "README.md" to the Trash?\n\nREADME.md', {
      title: "Move to Trash",
      kind: "warning",
      okLabel: "Move to Trash",
      cancelLabel: "Cancel",
    });
    expect(invoked("move_to_trash")).toEqual([]);

    const opens = invoked("open_root").length;
    m.ask.mockResolvedValueOnce(true);
    menuAction('Move "README.md" to Trash…');
    await flush();
    expect(invoked("move_to_trash")).toEqual([{ path: "/repo/README.md" }]);
    expect(invoked("open_root")).toHaveLength(opens + 1);
    expect(document.querySelector(".tree-row.selected")).toBeNull();
  });

  it("explains trashing a folder and a symlink", async () => {
    await bootRepo({ handlers: { move_to_trash: () => undefined } });
    row("envs").click();
    await flush();
    row("prod").click();
    await flush();
    m.ask.mockResolvedValue(true);

    rightClick(row("prod"));
    await flush();
    menuAction('Move "prod" to Trash…');
    await flush();
    expect(m.ask.mock.lastCall![0]).toBe('Move the folder "prod" and everything in it to the Trash?\n\nenvs/prod');

    rightClick(row("providers.tf"));
    await flush();
    // Another row selected meanwhile keeps its selection.
    row("main.tf").click();
    menuAction('Move "providers.tf" to Trash…');
    await flush();
    expect(m.ask.mock.lastCall![0]).toBe(
      'Move "providers.tf" to the Trash?\n\nenvs/prod/providers.tf\n\nIt\'s a symbolic link: only the link is removed, not what it points to.',
    );
    expect(invoked("move_to_trash")).toHaveLength(2);
    expect(row("main.tf").classList.contains("selected")).toBe(true);
  });

  it("reports a failed move to the Trash", async () => {
    await bootRepo({
      handlers: {
        move_to_trash: () => {
          throw "Couldn't move /repo/README.md to the Trash: busy";
        },
      },
    });
    rightClick(row("README.md"));
    await flush();
    m.ask.mockResolvedValueOnce(true);
    const opens = invoked("open_root").length;
    menuAction('Move "README.md" to Trash…');
    await flush();
    expect(m.message).toHaveBeenCalledWith("Couldn't move /repo/README.md to the Trash: busy", { title: "Move to Trash", kind: "error" });
    expect(invoked("open_root")).toHaveLength(opens);
  });

  it("runs Plan and Apply… from the menu", async () => {
    await bootRepo();
    row("envs").click();
    await flush();
    rightClick(row("prod"));
    await flush();
    menuAction("Apply…");
    await flush();
    expect(invoked("run_plan")).toEqual([{ dir: "/repo/envs/prod" }]);
    expect(tabLabels()).toEqual(["apply · envs/prod"]);
  });

  it("imports with the dialog's request, or not at all when cancelled", async () => {
    await bootRepo({ handlers: { run_import: () => 9 } });
    row("envs").click();
    await flush();
    rightClick(row("prod"));
    await flush();
    menuAction("Import…");
    await flush();
    expect(m.openImportDialog).toHaveBeenCalledWith("/repo/envs/prod", "envs/prod");
    expect(invoked("run_import")).toEqual([]);

    const request = { address: "a.b", id: "x", vars: [] };
    m.openImportDialog.mockResolvedValueOnce(request);
    menuAction("Import…");
    await flush();
    expect(invoked("run_import")).toEqual([{ dir: "/repo/envs/prod", request }]);
    expect(tabLabels()).toEqual(["import · envs/prod"]);
  });

  it("suppresses the webview menu except in text fields", async () => {
    await boot();
    const ctx = (el: HTMLElement) => {
      document.body.append(el);
      return rightClick(el).defaultPrevented;
    };
    expect(ctx(document.createElement("div"))).toBe(true);
    expect(ctx(document.createElement("input"))).toBe(false);
    expect(ctx(document.createElement("textarea"))).toBe(false);
  });
});

describe("workspace changes", () => {
  it("ignores changes with no folder open", async () => {
    await boot();
    emit("workspace://changed", { structure: true, gitRefs: true, worktree: true });
    await flush();
    expect(invoked("open_root")).toEqual([]);
    expect(m.refreshCommits).not.toHaveBeenCalled();
    expect(m.refreshUncommitted).not.toHaveBeenCalled();
  });

  it("refreshes only the affected views", async () => {
    await bootRepo();
    const change = (c: Record<string, boolean>) =>
      emit("workspace://changed", { worktree: false, structure: false, folders: false, gitIndex: false, gitRefs: false, ...c });

    change({ structure: true });
    await flush();
    expect(invoked("open_root")).toHaveLength(2);
    expect(m.refreshCommits).not.toHaveBeenCalled();
    expect(m.refreshUncommitted).not.toHaveBeenCalled();

    change({ gitRefs: true, worktree: true });
    change({ folders: true });
    expect(m.refreshCommits).toHaveBeenCalledTimes(2);
    expect(m.refreshUncommitted).not.toHaveBeenCalled();

    change({ worktree: true });
    change({ gitIndex: true });
    expect(m.refreshUncommitted).toHaveBeenCalledTimes(2);

    change({});
    await flush();
    expect(invoked("open_root")).toHaveLength(2);
    expect(m.refreshCommits).toHaveBeenCalledTimes(2);
    expect(m.refreshUncommitted).toHaveBeenCalledTimes(2);
  });
});

describe("runs", () => {
  it("shows a plan's output and outcome in its own tab", async () => {
    await bootRepo();
    plan("/repo/envs/prod");
    await flush();
    expect(invoked("run_plan")).toEqual([{ dir: "/repo/envs/prod" }]);
    expect(tabLabels()).toEqual(["plan · envs/prod"]);
    expect(tabs()[0].className).toBe("run-tab running selected");
    expect(tabs()[0].title).toBe("/repo/envs/prod");
    expect(closeButton(0).hidden).toBe(true);
    expect(closeButton(0).getAttribute("aria-label")).toBe("Close plan · envs/prod");
    expect(closeButton(0).title).toBe("Close (Ctrl+W)");
    // Label first, close button second, off macOS.
    expect([...tabs()[0].children].map((c) => c.className)).toEqual(["run-tab-label", "run-tab-close"]);
    expect(byId("run-header").hidden).toBe(false);
    expect(byId("run-title").textContent).toBe("tofu plan — /repo/envs/prod");
    expect(byId("run-status").className).toBe("status running");
    expect(status()).toBe("running…");
    expect(byId("run-cancel").hidden).toBe(false);
    expect(byId("run-apply").hidden).toBe(true);

    out(1, "\x1b[32mgreen");
    out(1, "still green");
    out(1, "warning", "stderr");
    out(1, "cloud: AWS profile prd", "gestalt");
    out(1, PLAN_LINE);
    expect(output().innerHTML).toBe(
      '<span class="ansi-fg-2">green</span>\n<span class="ansi-fg-2">still green</span>\n' +
        '<span class="stderr">warning\n</span><span class="gestalt">cloud: AWS profile prd\n</span>' +
        `<span class="ansi-fg-2">${PLAN_LINE}</span>\n`,
    );

    exitEv(1, { hasChanges: true });
    expect(status()).toBe(PLAN_LINE);
    expect(byId("run-status").className).toBe("status succeeded");
    expect(tabs()[0].className).toBe("run-tab succeeded plan-ready selected");
    expect(byId("run-apply").hidden).toBe(false);
    expect(byId("run-cancel").hidden).toBe(true);
    expect(closeButton(0).hidden).toBe(false);
    // Reselecting re-renders from scratch with fresh colour state.
    tabs()[0].click();
    expect(output().textContent).toBe(`green\nstill green\nwarning\ncloud: AWS profile prd\n${PLAN_LINE}\n`);
  });

  it("puts the close button first on macOS", async () => {
    await bootRepo({ userAgent: "Macintosh" });
    plan("/repo/envs/prod");
    await flush();
    expect([...tabs()[0].children].map((c) => c.className)).toEqual(["run-tab-close", "run-tab-label"]);
    expect(closeButton(0).title).toBe("Close (⌘W)");
  });

  it("labels runs relative to the open folder", async () => {
    await boot();
    plan("/elsewhere/app");
    await flush();
    expect(tabLabels()).toEqual(["plan · /elsewhere/app"]);

    vi.resetModules();
    loadIndexHtml();
    let id = 10;
    await bootRepo({ handlers: { run_plan: () => id++ } });
    plan("/repo");
    plan("/other/app");
    await flush();
    expect(tabLabels()).toEqual(["plan · repo", "plan · /other/app"]);

    vi.resetModules();
    loadIndexHtml();
    await boot({ lastRoot: "/", handlers: { run_plan: () => 3 } });
    plan("/");
    await flush();
    expect(tabLabels()).toEqual(["plan · /"]);

    vi.resetModules();
    loadIndexHtml();
    await boot({ lastRoot: "C:\\infra", handlers: { run_plan: () => 4 } });
    plan("C:\\infra\\net");
    await flush();
    expect(tabLabels()).toEqual(["plan · net"]);
  });

  it("keeps output and exit events that arrive before the run id", async () => {
    await bootRepo();
    const d = deferred<number>();
    handlers.run_plan = () => d.promise;
    plan("/repo/envs/prod");
    await flush();
    out(5, "early 1");
    out(5, "early 2");
    exitEv(5, { hasChanges: false });
    d.resolve(5);
    await flush();
    expect(output().textContent).toBe("early 1\nearly 2\n");
    expect(status()).toBe("no changes");

    // An exit with no output first.
    const d2 = deferred<number>();
    handlers.run_plan = () => d2.promise;
    plan("/repo/envs/prod");
    await flush();
    exitEv(6, { success: false, code: 1, error: "init failed" });
    d2.resolve(6);
    await flush();
    expect(output().textContent).toBe("init failed\n");
    expect(status()).toBe("failed (exit 1)");
  });

  it("shows a run that couldn't be started", async () => {
    await bootRepo({
      handlers: {
        run_plan: () => {
          throw "backend unavailable";
        },
      },
    });
    plan("/repo/envs/prod");
    await flush();
    expect(tabLabels()).toEqual(["plan · envs/prod"]);
    expect(output().innerHTML).toBe('<span class="stderr">backend unavailable\n</span>');
    expect(status()).toBe("failed");
  });

  it("follows output only when scrolled to the bottom, and only for the shown run", async () => {
    await bootRepo();
    handlers.run_plan = () => 1;
    plan("/repo/a");
    await flush();
    handlers.run_plan = () => 2;
    plan("/repo/b");
    await flush();
    expect(selectedTab()).toBe(1);

    let top = 0;
    const el = output();
    Object.defineProperty(el, "scrollHeight", { configurable: true, get: () => 1000 });
    Object.defineProperty(el, "clientHeight", { configurable: true, get: () => 100 });
    Object.defineProperty(el, "scrollTop", { configurable: true, get: () => top, set: (v) => (top = v) });

    top = 880; // within 40px of the bottom
    out(2, "b1");
    expect(top).toBe(1000);
    top = 500; // scrolled up to read
    out(2, "b2");
    expect(top).toBe(500);

    out(1, "a1");
    expect(output().textContent).toBe("b1\nb2\n");
    tabs()[0].click();
    expect(output().textContent).toBe("a1\n");
    expect(top).toBe(1000);
  });

  it("closes finished tabs, picking the last remaining one", async () => {
    await bootRepo();
    for (const id of [1, 2, 3]) {
      handlers.run_plan = () => id;
      plan(`/repo/r${id}`);
      await flush();
    }
    // Running tabs can't be closed by middle-click.
    tabs()[1].dispatchEvent(new MouseEvent("auxclick", { button: 1 }));
    expect(tabs()).toHaveLength(3);

    exitEv(1);
    exitEv(2);
    exitEv(3);
    tabs()[0].click();
    expect(selectedTab()).toBe(0);
    // Other buttons don't close.
    tabs()[1].dispatchEvent(new MouseEvent("auxclick", { button: 2 }));
    expect(tabs()).toHaveLength(3);
    // Closing an unselected tab keeps the selection.
    tabs()[1].dispatchEvent(new MouseEvent("auxclick", { button: 1 }));
    expect(tabLabels()).toEqual(["plan · r1", "plan · r3"]);
    expect(selectedTab()).toBe(0);
    // Closing the selected tab selects the last one (and doesn't reselect the closed one).
    closeButton(0).click();
    expect(tabLabels()).toEqual(["plan · r3"]);
    expect(selectedTab()).toBe(0);
    closeButton(0).click();
    expect(tabs()).toHaveLength(0);
    expect(byId("run-header").hidden).toBe(true);
    expect(output().textContent).toBe("");
    expect(invoked("discard_plan")).toEqual([]);
  });

  it("discards a ready plan when its tab is closed", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await bootRepo({ handlers: { discard_plan: () => undefined } });
    plan("/repo/a");
    await flush();
    exitEv(1, { hasChanges: true });
    closeButton(0).click();
    expect(invoked("discard_plan")).toEqual([{ planRunId: 1 }]);

    handlers.discard_plan = () => {
      throw "already gone";
    };
    plan("/repo/a");
    await flush();
    exitEv(1, { hasChanges: true });
    closeButton(0).click();
    await flush();
    expect(error).toHaveBeenCalledWith("already gone");
  });

  it("cancels the selected run", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await bootRepo({ handlers: { cancel_tofu: () => undefined } });
    byId("run-cancel").click();
    expect(invoked("cancel_tofu")).toEqual([]);

    handlers.run_plan = () => 4;
    plan("/repo/a");
    await flush();
    byId("run-cancel").click();
    expect(invoked("cancel_tofu")).toEqual([{ runId: 4 }]);
    exitEv(4, { cancelled: true, success: false, code: 130 });
    expect(status()).toBe("cancelled");

    handlers.cancel_tofu = () => {
      throw "not running";
    };
    byId("run-cancel").click();
    await flush();
    expect(error).toHaveBeenCalledWith("not running");
  });

  it("updates an unselected run's tab without disturbing the shown run", async () => {
    await bootRepo();
    handlers.run_plan = () => 1;
    plan("/repo/a");
    await flush();
    handlers.run_plan = () => 2;
    plan("/repo/b");
    await flush();
    exitEv(1, { success: false, code: 2 });
    expect(tabs()[0].className).toBe("run-tab failed");
    expect(byId("run-title").textContent).toBe("tofu plan — /repo/b");
    expect(status()).toBe("running…");
  });

  it("plans a failed or cancelled run again in its own tab", async () => {
    await bootRepo();
    byId("run-replan").click(); // nothing selected
    handlers.run_plan = () => 1;
    plan("/repo/a");
    await flush();
    expect(byId("run-replan").hidden).toBe(true);
    handlers.run_plan = () => 2;
    plan("/repo/b");
    await flush();
    tabs()[0].click();
    exitEv(1, { success: false, code: 1 });
    expect(status()).toBe("failed (exit 1)");
    expect(byId("run-replan").hidden).toBe(false);

    handlers.run_plan = () => 3;
    byId("run-replan").click();
    await flush();
    expect(invoked("run_plan")).toEqual([{ dir: "/repo/a" }, { dir: "/repo/b" }, { dir: "/repo/a" }]);
    // Same slot, now running; the failed run's output is gone.
    expect(tabLabels()).toEqual(["plan · a", "plan · b"]);
    expect(selectedTab()).toBe(0);
    expect(status()).toBe("running…");
    expect(byId("run-replan").hidden).toBe(true);
    expect(output().textContent).toBe("");

    exitEv(3, { cancelled: true, success: false, code: 130 });
    expect(byId("run-replan").hidden).toBe(false);
    exitEv(3, { hasChanges: false });
    expect(status()).toBe("no changes");
    expect(byId("run-replan").hidden).toBe(true);
    // A hidden button does nothing.
    byId("run-replan").click();
    await flush();
    expect(invoked("run_plan")).toHaveLength(3);
  });

  it("plans a failed apply again as an apply", async () => {
    await bootRepo({ handlers: { apply_plan: () => undefined } });
    applyPlan("/repo/app");
    await flush();
    exitEv(1, { success: false, code: 1 });
    handlers.run_plan = () => 2;
    byId("run-replan").click();
    await flush();
    expect(tabLabels()).toEqual(["apply · app"]);
    out(2, PLAN_LINE);
    m.ask.mockResolvedValueOnce(false);
    exitEv(2, { hasChanges: true });
    await flush();
    expect(m.ask).toHaveBeenCalledTimes(1);
  });

  it("opens a new tab if the failed one closes while planning again", async () => {
    await bootRepo();
    plan("/repo/a");
    await flush();
    exitEv(1, { success: false, code: 1 });
    handlers.run_plan = () => 2;
    byId("run-replan").click();
    closeButton(0).click();
    await flush();
    expect(tabLabels()).toEqual(["plan · a"]);
    expect(status()).toBe("running…");
  });

  it("doesn't offer to plan a failed import again", async () => {
    await bootRepo({ handlers: { run_import: () => 9 } });
    row("envs").click();
    await flush();
    rightClick(row("prod"));
    await flush();
    m.openImportDialog.mockResolvedValueOnce({ address: "a.b", id: "x", vars: [] });
    menuAction("Import…");
    await flush();
    exitEv(9, { success: false, code: 1 });
    expect(status()).toBe("failed (exit 1)");
    expect(byId("run-replan").hidden).toBe(true);
  });
});

describe("tab bar scrolling", () => {
  /**
   * Lay the tab bar out as WebKit would: 250px wide, 100px tabs 4px apart
   * after 8px padding, scrolled by scrollLeft, which rebuilding resets to 0.
   */
  function layOutTabBar() {
    const bar = byId("run-tabs");
    let scroll = 0;
    const max = () => Math.max(0, 8 + bar.children.length * 104 + 4 - 250);
    Object.defineProperty(bar, "scrollLeft", {
      get: () => scroll,
      set: (v: number) => (scroll = Math.min(Math.max(0, v), max())),
    });
    const replace = bar.replaceChildren.bind(bar);
    bar.replaceChildren = (...nodes) => {
      replace();
      scroll = 0;
      replace(...nodes);
    };
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this === bar) return new DOMRect(0, 0, 250, 37);
      const i = [...bar.children].indexOf(this);
      return new DOMRect(8 + i * 104 - scroll, 6, 100, 25);
    });
    return bar;
  }

  async function openTabs(n: number) {
    for (let id = 1; id <= n; id++) {
      handlers.run_plan = () => id;
      plan(`/repo/t${id}`);
      await flush();
    }
  }

  it("shows a new tab at the end of the bar", async () => {
    await bootRepo();
    const bar = layOutTabBar();
    await openTabs(5);
    // Tab 5 spans 424..524: scrolled so its right edge sits 8px inside the bar.
    expect(bar.scrollLeft).toBe(524 - 242);
  });

  it("keeps the bar's place when selecting a visible tab", async () => {
    await bootRepo();
    const bar = layOutTabBar();
    await openTabs(5);
    bar.scrollLeft = 200;
    tabs()[3].click(); // spans 320..420: within the 208..442 shown
    expect(selectedTab()).toBe(3);
    expect(bar.scrollLeft).toBe(200);
  });

  it("scrolls a partly hidden tab into view when selected", async () => {
    await bootRepo();
    const bar = layOutTabBar();
    await openTabs(5);
    tabs()[2].click(); // spans 216..316 in the bar's content: its start is hidden
    expect(bar.scrollLeft).toBe(216 - 8);
  });

  it("leaves the bar where the user scrolled it as output arrives", async () => {
    await bootRepo();
    const bar = layOutTabBar();
    await openTabs(5);
    bar.scrollLeft = 0;
    out(5, "more");
    exitEv(4);
    expect(bar.scrollLeft).toBe(0);
  });
});

describe("one tab per folder", () => {
  it("plans again in the folder's finished tab, dropping its unapplied plan", async () => {
    await bootRepo({ handlers: { discard_plan: () => undefined } });
    plan("/repo/a");
    await flush();
    handlers.run_plan = () => 2;
    plan("/repo/b");
    await flush();
    out(1, PLAN_LINE);
    exitEv(1, { hasChanges: true });

    handlers.run_plan = () => 3;
    applyPlan("/repo/a");
    await flush();
    expect(invoked("discard_plan")).toEqual([{ planRunId: 1 }]);
    expect(tabLabels()).toEqual(["apply · a", "plan · b"]);
    expect(selectedTab()).toBe(0);
    expect(output().textContent).toBe("");
    expect(status()).toBe("running…");
  });

  it("waits for the folder's run to finish, then runs in its tab", async () => {
    await bootRepo({ handlers: { apply_plan: () => undefined } });
    plan("/repo/a");
    await flush();
    handlers.run_plan = () => 2;
    plan("/repo/b");
    await flush();
    expect(selectedTab()).toBe(1);

    plan("/repo/a");
    await flush();
    expect(invoked("run_plan")).toHaveLength(2);
    // Shown, with what's waiting.
    expect(selectedTab()).toBe(0);
    expect(status()).toBe("running… · plan queued");
    // An apply asked for too covers the plan.
    applyPlan("/repo/a");
    plan("/repo/a");
    await flush();
    expect(status()).toBe("running… · apply queued");

    handlers.run_plan = () => 3;
    exitEv(1, { hasChanges: false });
    await flush();
    expect(invoked("run_plan")).toEqual([{ dir: "/repo/a" }, { dir: "/repo/b" }, { dir: "/repo/a" }]);
    expect(tabLabels()).toEqual(["apply · a", "plan · b"]);
    expect(status()).toBe("running…");

    // The queued apply still asks first.
    out(3, PLAN_LINE);
    m.ask.mockResolvedValueOnce(true);
    exitEv(3, { hasChanges: true });
    await flush();
    expect(invoked("apply_plan")).toEqual([{ planRunId: 3 }]);
  });

  it("waits while the apply question is open", async () => {
    await bootRepo();
    applyPlan("/repo/a");
    await flush();
    out(1, PLAN_LINE);
    const answer = deferred<boolean>();
    m.ask.mockReturnValueOnce(answer.promise);
    exitEv(1, { hasChanges: true });
    await flush();

    plan("/repo/a");
    await flush();
    expect(invoked("run_plan")).toHaveLength(1);
    expect(status()).toBe(`${PLAN_LINE} (not applied) · plan queued`);
    // The Apply button doesn't ask a second time meanwhile.
    byId("run-apply").click();
    await flush();
    expect(m.ask).toHaveBeenCalledTimes(1);

    handlers.run_plan = () => 2;
    answer.resolve(false);
    await flush();
    expect(invoked("run_plan")).toHaveLength(2);
    expect(tabLabels()).toEqual(["plan · a"]);
    expect(status()).toBe("running…");
  });

  it("waits for an apply that was confirmed", async () => {
    await bootRepo({ handlers: { apply_plan: () => undefined } });
    applyPlan("/repo/a");
    await flush();
    out(1, PLAN_LINE);
    const answer = deferred<boolean>();
    m.ask.mockReturnValueOnce(answer.promise);
    exitEv(1, { hasChanges: true });
    await flush();
    plan("/repo/a");
    answer.resolve(true);
    await flush();
    expect(status()).toBe("applying… · plan queued");

    handlers.run_plan = () => 2;
    exitEv(1);
    await flush();
    expect(invoked("run_plan")).toHaveLength(2);
    expect(tabLabels()).toEqual(["plan · a"]);
  });

  it("drops the waiting action when the run is cancelled", async () => {
    await bootRepo({ handlers: { cancel_tofu: () => undefined } });
    byId("run-cancel").click(); // nothing selected
    plan("/repo/a");
    await flush();
    plan("/repo/a");
    await flush();
    expect(status()).toBe("running… · plan queued");
    byId("run-cancel").click();
    expect(invoked("cancel_tofu")).toEqual([{ runId: 1 }]);
    expect(status()).toBe("running…");
    exitEv(1, { cancelled: true, success: false, code: 130 });
    await flush();
    expect(invoked("run_plan")).toHaveLength(1);
  });

  it("waits for a run that's still starting, or an import in the folder", async () => {
    await bootRepo({ handlers: { run_import: () => 9 } });
    const d = deferred<number>();
    handlers.run_plan = () => d.promise;
    plan("/repo/envs/prod");
    plan("/repo/envs/prod");
    await flush();
    expect(invoked("run_plan")).toHaveLength(1);
    d.resolve(1);
    await flush();
    expect(tabLabels()).toEqual(["plan · envs/prod"]);
    expect(invoked("run_plan")).toHaveLength(1);
    handlers.run_plan = () => 2;
    exitEv(1, { hasChanges: false });
    await flush();
    expect(invoked("run_plan")).toHaveLength(2);
    expect(tabLabels()).toEqual(["plan · envs/prod"]);
    exitEv(2, { hasChanges: false });

    // An import isn't the folder's tab, but tofu can't plan while it runs.
    row("envs").click();
    await flush();
    rightClick(row("prod"));
    await flush();
    m.openImportDialog.mockResolvedValueOnce({ address: "a.b", id: "x", vars: [] });
    menuAction("Import…");
    await flush();
    handlers.run_plan = () => 3;
    menuAction("Plan");
    await flush();
    expect(invoked("run_plan")).toHaveLength(2);
    expect(status()).toBe("no changes · plan queued");
    exitEv(9);
    await flush();
    expect(invoked("run_plan")).toHaveLength(3);
    expect(tabLabels()).toEqual(["plan · envs/prod", "import · envs/prod"]);
    expect(selectedTab()).toBe(0);
  });

  it("opens a new tab if the old one's plan was applied while starting", async () => {
    await bootRepo({ handlers: { apply_plan: () => undefined } });
    plan("/repo/a");
    await flush();
    out(1, PLAN_LINE);
    exitEv(1, { hasChanges: true });
    const d = deferred<number>();
    handlers.run_plan = () => d.promise;
    plan("/repo/a");
    m.ask.mockResolvedValueOnce(true);
    byId("run-apply").click();
    await flush();
    expect(invoked("apply_plan")).toEqual([{ planRunId: 1 }]);
    d.resolve(2);
    await flush();
    expect(tabLabels()).toEqual(["apply · a", "plan · a"]);
    expect(selectedTab()).toBe(1);
  });
});

describe("applying a plan", () => {
  async function readyPlan(extra: Record<string, Handler> = {}) {
    await bootRepo({ handlers: { apply_plan: () => undefined, ...extra } });
    plan("/repo/app");
    await flush();
    out(1, PLAN_LINE);
    exitEv(1, { hasChanges: true });
  }

  it("asks, then applies the saved plan in the same tab", async () => {
    await readyPlan();
    m.ask.mockResolvedValueOnce(true);
    byId("run-apply").click();
    await flush();
    expect(m.ask).toHaveBeenCalledWith(
      `Apply this plan to\n/repo/app?\n\n${PLAN_LINE}\n\nThis will change real infrastructure.`,
      { title: "Apply plan", kind: "warning", okLabel: "Apply", cancelLabel: "Cancel" },
    );
    expect(invoked("apply_plan")).toEqual([{ planRunId: 1 }]);
    expect(tabLabels()).toEqual(["apply · app"]);
    expect(byId("run-title").textContent).toBe("tofu apply — /repo/app");
    expect(status()).toBe("applying…");
    expect(byId("run-apply").hidden).toBe(true);
    expect(tabs()[0].classList.contains("plan-ready")).toBe(false);

    out(1, "Apply complete!");
    exitEv(1);
    expect(status()).toBe(`applied — ${PLAN_LINE}`);
    expect(byId("run-apply").hidden).toBe(true);
  });

  it("does nothing when declined", async () => {
    await readyPlan();
    m.ask.mockResolvedValueOnce(false);
    byId("run-apply").click();
    await flush();
    expect(invoked("apply_plan")).toEqual([]);
    expect(status()).toBe(PLAN_LINE);
  });

  it("uses a generic summary when tofu printed none", async () => {
    await bootRepo({ handlers: { apply_plan: () => undefined } });
    plan("/repo/app");
    await flush();
    exitEv(1, { hasChanges: true });
    m.ask.mockResolvedValueOnce(false);
    byId("run-apply").click();
    await flush();
    expect(m.ask.mock.calls[0][0]).toContain("\n\nThe plan has changes.\n\n");
  });

  it("keeps the plan applicable when the apply can't start", async () => {
    await readyPlan({
      apply_plan: () => {
        throw "folder busy";
      },
    });
    m.ask.mockResolvedValueOnce(true);
    byId("run-apply").click();
    await flush();
    expect(byId("run-apply").hidden).toBe(false);
    expect(output().textContent).toContain("folder busy\n");
    expect(status()).toBe("failed");

    // Same via an exit event reporting the apply never started.
    m.ask.mockResolvedValueOnce(true);
    handlers.apply_plan = () => undefined;
    byId("run-apply").click();
    await flush();
    exitEv(1, { success: false, code: null, started: false, error: "env error" });
    expect(byId("run-apply").hidden).toBe(false);

    // An apply that ran and failed leaves nothing to apply.
    m.ask.mockResolvedValueOnce(true);
    byId("run-apply").click();
    await flush();
    exitEv(1, { success: false, code: 1 });
    expect(byId("run-apply").hidden).toBe(true);
    expect(status()).toBe("failed (exit 1)");
  });

  it("doesn't apply a plan whose tab was closed while asking", async () => {
    await readyPlan({ discard_plan: () => undefined });
    const answer = deferred<boolean>();
    m.ask.mockReturnValueOnce(answer.promise);
    byId("run-apply").click();
    await flush();
    closeButton(0).click();
    answer.resolve(true);
    await flush();
    expect(invoked("discard_plan")).toEqual([{ planRunId: 1 }]);
    expect(invoked("apply_plan")).toEqual([]);
  });

  it("applies without redrawing the header when another tab is shown", async () => {
    await readyPlan();
    handlers.run_plan = () => 2;
    const answer = deferred<boolean>();
    m.ask.mockReturnValueOnce(answer.promise);
    byId("run-apply").click();
    await flush();
    plan("/repo/other");
    await flush();
    answer.resolve(true);
    await flush();
    expect(invoked("apply_plan")).toEqual([{ planRunId: 1 }]);
    expect(byId("run-title").textContent).toBe("tofu plan — /repo/other");
    expect(tabLabels()).toEqual(["apply · app", "plan · other"]);
  });

  it("ignores a stale Apply click", async () => {
    await readyPlan();
    m.ask.mockResolvedValueOnce(true);
    byId("run-apply").click();
    await flush();
    // The button is hidden now; a click that still gets through does nothing.
    byId("run-apply").click();
    await flush();
    expect(m.ask).toHaveBeenCalledTimes(1);
  });

  it("ignores Apply with no run shown", async () => {
    await bootRepo();
    byId("run-apply").click();
    await flush();
    expect(m.ask).not.toHaveBeenCalled();
  });

  it("Apply… asks once the plan is ready, selecting its tab", async () => {
    await bootRepo({ handlers: { apply_plan: () => undefined } });
    applyPlan("/repo/app");
    await flush();
    expect(tabLabels()).toEqual(["apply · app"]);
    handlers.run_plan = () => 2;
    plan("/repo/other");
    await flush();
    expect(selectedTab()).toBe(1);

    m.ask.mockResolvedValueOnce(false);
    out(1, PLAN_LINE);
    exitEv(1, { hasChanges: true });
    await flush();
    expect(selectedTab()).toBe(0);
    expect(m.ask).toHaveBeenCalledTimes(1);
    expect(status()).toBe(`${PLAN_LINE} (not applied)`);

    // Only once: the Apply button covers retries.
    m.ask.mockResolvedValueOnce(true);
    byId("run-apply").click();
    await flush();
    expect(invoked("apply_plan")).toEqual([{ planRunId: 1 }]);
  });

  it("Apply… with no changes doesn't ask", async () => {
    await bootRepo();
    applyPlan("/repo/app");
    await flush();
    exitEv(1, { hasChanges: false });
    await flush();
    expect(m.ask).not.toHaveBeenCalled();
    expect(status()).toBe("no changes");
  });
});

describe("fixing the state digest", () => {
  const PROD = "/repo/envs/prod";
  const check = (extra: Record<string, unknown> = {}) => ({
    bucket: "states",
    key: "prod/terraform.tfstate",
    table: "locks",
    lockId: "states/prod/terraform.tfstate-md5",
    stored: "0123",
    actual: "abcd",
    size: 2048,
    ...extra,
  });
  const TITLE = { title: "Fix state digest" };

  /** Boot with /repo open and choose Fix State Digest… on prod. */
  async function fixFromTree(handlersExtra: Record<string, Handler> = {}) {
    await bootRepo({ handlers: handlersExtra });
    row("envs").click();
    await flush();
    rightClick(row("prod"));
    await flush();
    menuAction("Fix State Digest…");
    await flush();
  }

  it("reports a failed check", async () => {
    await fixFromTree({
      state_digest_check: () => {
        throw "No backend found";
      },
    });
    expect(invoked("state_digest_check")).toEqual([{ dir: PROD }]);
    expect(m.message).toHaveBeenCalledWith("No backend found", { ...TITLE, kind: "error" });
    expect(m.ask).not.toHaveBeenCalled();
  });

  it("says when there is nothing to fix", async () => {
    await fixFromTree({ state_digest_check: () => check({ table: null }) });
    expect(m.message).toHaveBeenLastCalledWith("The backend of envs/prod has no dynamodb_table, so it keeps no state digest.", TITLE);

    const retry = "\n\nIf init still fails, S3 may have been slow to update: wait a minute and try again.";
    handlers.state_digest_check = () => check({ stored: null });
    rightClick(row("prod"));
    await flush();
    menuAction("Fix State Digest…");
    await flush();
    expect(m.message).toHaveBeenLastCalledWith(
      "No digest is stored in locks for this state, so tofu doesn't check one.\n\n" +
        "State: s3://states/prod/terraform.tfstate\nMD5 abcd (2.0 KB)" +
        retry,
      TITLE,
    );

    handlers.state_digest_check = () => check({ stored: "abcd" });
    menuAction("Fix State Digest…");
    await flush();
    expect(m.message).toHaveBeenLastCalledWith(
      "The digest in locks matches the state, so there is nothing to fix.\n\n" +
        "State: s3://states/prod/terraform.tfstate\nMD5 abcd (2.0 KB)" +
        retry,
      TITLE,
    );
    expect(m.ask).not.toHaveBeenCalled();
    expect(invoked("state_digest_fix")).toEqual([]);
  });

  it("asks, sets the digest to the state's MD5, then offers to plan", async () => {
    m.ask.mockResolvedValue(true);
    await fixFromTree({ state_digest_check: () => check(), state_digest_fix: () => "Set the digest to abcd." });
    expect(m.ask).toHaveBeenNthCalledWith(
      1,
      "The digest in locks doesn't match the state of\nenvs/prod, so tofu refuses it.\n\n" +
        "State: s3://states/prod/terraform.tfstate\nMD5 abcd (2.0 KB)\nDigest: 0123\n\n" +
        "Set the digest to abcd?\n\nMake sure nobody else is running tofu on this state.",
      { ...TITLE, kind: "warning", okLabel: "Set Digest", cancelLabel: "Cancel" },
    );
    expect(invoked("state_digest_fix")).toEqual([{ dir: PROD, stored: "0123", actual: "abcd" }]);
    expect(m.ask).toHaveBeenNthCalledWith(2, "Set the digest to abcd.\n\nPlan envs/prod now?", {
      ...TITLE,
      okLabel: "Plan",
      cancelLabel: "Not Now",
    });
    expect(invoked("run_plan")).toEqual([{ dir: PROD }]);
    expect(tabLabels()).toEqual(["plan · envs/prod"]);
  });

  it("offers to remove the digest when there's no state, and reports a failed fix", async () => {
    m.ask.mockResolvedValueOnce(false);
    await fixFromTree({
      state_digest_check: () => check({ actual: null, size: null }),
      state_digest_fix: () => {
        throw "The state or its digest changed since the check. Check again.";
      },
    });
    const [text, opts] = m.ask.mock.lastCall!;
    expect(text).toContain("State: s3://states/prod/terraform.tfstate\n(missing)\nDigest: 0123\n\n");
    expect(text).toContain(
      "Remove the digest? With no state object, tofu then starts from an empty state.\n\n" +
        "If the state was deleted by mistake, restore it in S3 (e.g. an earlier version) instead.",
    );
    expect(opts.okLabel).toBe("Remove Digest");
    // Declined: nothing written.
    expect(invoked("state_digest_fix")).toEqual([]);

    m.ask.mockResolvedValueOnce(true);
    menuAction("Fix State Digest…");
    await flush();
    expect(invoked("state_digest_fix")).toEqual([{ dir: PROD, stored: "0123", actual: null }]);
    expect(m.message).toHaveBeenCalledWith("The state or its digest changed since the check. Check again.", {
      ...TITLE,
      kind: "error",
    });
    expect(m.ask).toHaveBeenCalledTimes(2);
  });

  it("describes an empty state object, and plans only when asked", async () => {
    m.ask.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await fixFromTree({ state_digest_check: () => check({ actual: null, size: 0 }), state_digest_fix: () => "Removed." });
    expect(m.ask.mock.calls[0][0]).toContain("State: s3://states/prod/terraform.tfstate\n(empty)\n");
    expect(m.ask).toHaveBeenCalledTimes(2);
    expect(invoked("run_plan")).toEqual([]);
  });

  it("is on a run's tab, and waits for its run to finish", async () => {
    await bootRepo({ handlers: { state_digest_check: () => check({ table: null }) } });
    plan(PROD);
    await flush();
    rightClick(tabs()[0]);
    await flush();
    const item = () => lastMenu().items.find((i) => i.text === "Fix State Digest…")!;
    // Running: the tab's item waits; the folder's says why.
    expect(item().enabled).toBe(false);
    row("envs").click();
    await flush();
    rightClick(row("prod"));
    await flush();
    menuAction("Fix State Digest…");
    await flush();
    expect(m.message).toHaveBeenCalledWith("Something is running in\nenvs/prod\n\nWait for it to finish, or cancel it.", TITLE);
    expect(invoked("state_digest_check")).toEqual([]);

    exitEv(1, { success: false, code: 1, started: false });
    rightClick(tabs()[0]);
    await flush();
    expect(item().enabled).toBe(true);
    menuAction("Fix State Digest…");
    await flush();
    expect(invoked("state_digest_check")).toEqual([{ dir: PROD }]);
  });

  it("isn't on a clean tab", async () => {
    m.ask.mockResolvedValue(true);
    await bootRepo({
      handlers: { clean_scan: () => ({ paths: ["/repo/a/.terraform"], dirs: 1, bytes: 1, errors: [] }), clean_caches: () => ({ paths: [], dirs: 0, bytes: 0, errors: [] }) },
    });
    emit("menu://clean-all");
    await flush();
    rightClick(tabs()[0]);
    await flush();
    expect(menuTexts()).not.toContain("Fix State Digest…");
  });
});

describe("unlocking the state", () => {
  const PROD = "/repo/envs/prod";
  const IN_DDB = "dynamodb://locks/states/prod/terraform.tfstate";
  const IN_S3 = "s3://states/prod/terraform.tfstate.tflock";
  const lock = (extra: Record<string, unknown> = {}) => ({
    place: IN_DDB,
    id: "e550",
    operation: "OperationTypePlan",
    who: "me@host",
    version: "1.13.11",
    created: "2026-12-16T13:58:05.247386Z",
    info: "",
    ...extra,
  });
  const check = (locks: unknown[], extra: Record<string, unknown> = {}) => ({
    bucket: "states",
    key: "prod/terraform.tfstate",
    table: "locks",
    lockfile: false,
    locks,
    ...extra,
  });
  const TITLE = { title: "Unlock state" };
  const NOW = Date.parse("2026-12-18T14:00:00Z");

  async function unlockFromTree(handlersExtra: Record<string, Handler> = {}) {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    await bootRepo({ handlers: handlersExtra });
    row("envs").click();
    await flush();
    rightClick(row("prod"));
    await flush();
    menuAction("Unlock State…");
    await flush();
  }

  async function again(result: unknown) {
    handlers.state_lock_check = () => result;
    rightClick(row("prod"));
    await flush();
    menuAction("Unlock State…");
    await flush();
  }

  it("reports a failed check, no locking, and an unlocked state", async () => {
    await unlockFromTree({
      state_lock_check: () => {
        throw "No backend found";
      },
    });
    expect(invoked("state_lock_check")).toEqual([{ dir: PROD }]);
    expect(m.message).toHaveBeenLastCalledWith("No backend found", { ...TITLE, kind: "error" });

    await again(check([], { table: null }));
    expect(m.message).toHaveBeenLastCalledWith(
      "The backend of envs/prod has no dynamodb_table or use_lockfile, so it doesn't lock its state.",
      TITLE,
    );
    await again(check([], { table: null, lockfile: true }));
    expect(m.message).toHaveBeenLastCalledWith("The state of envs/prod isn't locked.\n\nState: s3://states/prod/terraform.tfstate", TITLE);
    expect(m.ask).not.toHaveBeenCalled();
  });

  it("shows a plan's lock, asks, removes it, then offers to plan", async () => {
    m.ask.mockResolvedValue(true);
    await unlockFromTree({
      state_lock_check: () => check([lock({ place: IN_S3 }), lock()], { lockfile: true }),
      state_lock_remove: () => `Removed lock e550 from ${IN_S3} and ${IN_DDB}.`,
    });
    expect(m.ask).toHaveBeenNthCalledWith(
      1,
      "The state of\nenvs/prod is locked.\n\n" +
        "ID: e550\nOperation: plan\nWho: me@host\nCreated: 2026-12-16 13:58 UTC (2 days ago)\nVersion: 1.13.11\n" +
        `Held in: ${IN_S3}\n  ${IN_DDB}\n\n` +
        "A plan doesn't write the state, so its lock is safe to remove once that run has stopped.\n\n" +
        "Remove the lock? Make sure the run that took it is no longer going, here or elsewhere.",
      { ...TITLE, kind: "warning", okLabel: "Unlock", cancelLabel: "Cancel" },
    );
    expect(invoked("state_lock_remove")).toEqual([{ dir: PROD, id: "e550" }]);
    expect(m.ask).toHaveBeenNthCalledWith(2, `Removed lock e550 from ${IN_S3} and ${IN_DDB}.\n\nPlan envs/prod now?`, {
      ...TITLE,
      okLabel: "Plan",
      cancelLabel: "Not Now",
    });
    expect(invoked("run_plan")).toEqual([{ dir: PROD }]);
  });

  it("warns about an apply's lock, shows other locks, and reports a failed removal", async () => {
    m.ask.mockResolvedValueOnce(false);
    await unlockFromTree({
      state_lock_check: () =>
        check([lock({ operation: "OperationTypeApply", who: "", version: "", info: "ci", created: "2026-12-18T11:30:00Z" }), lock({ id: "f00d", place: IN_S3 })]),
      state_lock_remove: () => {
        throw "The lock changed since the check. Check again.";
      },
    });
    const [text] = m.ask.mock.lastCall!;
    expect(text).toContain(
      "ID: e550\nOperation: apply\nWho: (unknown)\nCreated: 2026-12-18 11:30 UTC (2 h ago)\nInfo: ci\n" +
        `Held in: ${IN_DDB}\nAnother lock is held in: ${IN_S3}\n\n` +
        "If that run died partway, the state may be incomplete: plan after unlocking to see where it stands.",
    );
    expect(invoked("state_lock_remove")).toEqual([]);

    m.ask.mockResolvedValueOnce(true);
    await again(check([lock()]));
    expect(m.message).toHaveBeenLastCalledWith("The lock changed since the check. Check again.", { ...TITLE, kind: "error" });
    expect(m.ask).toHaveBeenCalledTimes(2);
  });

  it("describes when a lock was taken, and plans only when asked", async () => {
    m.ask.mockResolvedValue(false);
    const created = async (c: string) => {
      await again(check([lock({ created: c })]));
      return /Created: (.*)/.exec(m.ask.mock.lastCall![0])![1];
    };
    await unlockFromTree({ state_lock_check: () => check([]) });
    expect(await created("2026-12-18T13:59:30Z")).toBe("2026-12-18 13:59 UTC (just now)");
    expect(await created("2026-12-18T13:15:00Z")).toBe("2026-12-18 13:15 UTC (45 min ago)");
    expect(await created("2026-12-19T00:00:00Z")).toBe("2026-12-19 00:00 UTC (just now)");
    expect(await created("yesterday")).toBe("yesterday");
    expect(await created("")).toBe("(unknown)");

    m.ask.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    handlers.state_lock_remove = () => "Removed.";
    await again(check([lock({ operation: "" })]));
    expect(m.ask.mock.calls[m.ask.mock.calls.length - 2][0]).toContain("Operation: (unknown)\n");
    expect(invoked("state_lock_remove")).toEqual([{ dir: PROD, id: "e550" }]);
    expect(invoked("run_plan")).toEqual([]);
  });

  it("won't remove a lock whose info can't be read", async () => {
    await unlockFromTree({ state_lock_check: () => check([lock({ id: "", operation: "", who: "", version: "", created: "" })]) });
    expect(m.message).toHaveBeenLastCalledWith(
      "The state of envs/prod is locked, but the lock's info can't be read.\n\n" +
        `ID: (unreadable)\nOperation: (unknown)\nWho: (unknown)\nCreated: (unknown)\nHeld in: ${IN_DDB}`,
      { ...TITLE, kind: "error" },
    );
    expect(m.ask).not.toHaveBeenCalled();
  });

  it("is on a run's tab, and waits for its run to finish", async () => {
    await bootRepo({ handlers: { state_lock_check: () => check([], { table: null }) } });
    plan(PROD);
    await flush();
    rightClick(tabs()[0]);
    await flush();
    const item = () => lastMenu().items.find((i) => i.text === "Unlock State…")!;
    expect(item().enabled).toBe(false);
    row("envs").click();
    await flush();
    rightClick(row("prod"));
    await flush();
    menuAction("Unlock State…");
    await flush();
    expect(m.message).toHaveBeenCalledWith("Something is running in\nenvs/prod\n\nWait for it to finish, or cancel it.", TITLE);
    expect(invoked("state_lock_check")).toEqual([]);

    exitEv(1, { success: false, code: 1, started: false });
    rightClick(tabs()[0]);
    await flush();
    expect(item().enabled).toBe(true);
    menuAction("Unlock State…");
    await flush();
    expect(invoked("state_lock_check")).toEqual([{ dir: PROD }]);
  });
});

describe("cleaning caches", () => {
  const found = { paths: ["/repo/a/.terraform", "/repo/b/.terraform"], dirs: 2, bytes: 2048, errors: [] };

  async function cleanFrom(handlersExtra: Record<string, Handler>) {
    await bootRepo({ handlers: handlersExtra });
    emit("menu://clean-all");
    await flush();
  }

  it("does nothing from the app menu with no folder open", async () => {
    await boot();
    emit("menu://clean-all");
    await flush();
    expect(invoked("clean_scan")).toEqual([]);
  });

  it("reports a failed scan", async () => {
    await cleanFrom({
      clean_scan: () => {
        throw "walk failed";
      },
    });
    expect(invoked("clean_scan")).toEqual([{ dir: "/repo" }]);
    expect(m.message).toHaveBeenCalledWith("walk failed", { title: "Clean caches", kind: "error" });
    expect(m.ask).not.toHaveBeenCalled();
  });

  it("says when there's nothing to clean", async () => {
    await cleanFrom({ clean_scan: () => ({ ...found, paths: [], dirs: 0, bytes: 0 }) });
    expect(m.message).toHaveBeenCalledWith("No .terraform folders under\n/repo", { title: "Clean caches" });
    expect(m.ask).not.toHaveBeenCalled();
  });

  it("asks first, and does nothing when declined", async () => {
    m.ask.mockResolvedValueOnce(false);
    await cleanFrom({ clean_scan: () => found });
    expect(m.ask).toHaveBeenCalledWith(
      "Remove 2 .terraform folders (2.0 KB) under\n/repo?\n\n" +
        "The next plan in each module runs tofu init to download them again.",
      { title: "Clean caches", kind: "warning", okLabel: "Remove", cancelLabel: "Cancel" },
    );
    expect(invoked("clean_caches")).toEqual([]);
    expect(tabs()).toHaveLength(0);
  });

  it("lists what was removed in a clean tab", async () => {
    const done = deferred<unknown>();
    m.ask.mockResolvedValueOnce(true);
    await cleanFrom({ clean_scan: () => found, clean_caches: () => done.promise });
    expect(tabLabels()).toEqual(["clean · repo"]);
    expect(byId("run-title").textContent).toBe("clean caches — /repo");
    expect(status()).toBe("cleaning…");
    expect(byId("run-cancel").hidden).toBe(true);

    done.resolve({ ...found, errors: [] });
    await flush();
    expect(output().innerHTML).toBe(
      "removed a/.terraform\nremoved b/.terraform\n" + '<span class="gestalt">Freed 2.0 KB.\n</span>',
    );
    expect(status()).toBe("freed 2.0 KB");
    expect(tabs()[0].className).toBe("run-tab succeeded selected");
  });

  it("shows removal errors and empty results", async () => {
    m.ask.mockResolvedValue(true);
    await cleanFrom({
      clean_scan: () => found,
      clean_caches: () => ({ ...found, paths: [], bytes: 0, errors: ["/repo/a/.terraform: busy"] }),
    });
    expect(output().innerHTML).toBe(
      '<span class="stderr">/repo/a/.terraform: busy\n</span><span class="gestalt">Freed 0 bytes.\n</span>',
    );
    expect(status()).toBe("nothing removed, with errors");

    vi.spyOn(Date, "now").mockReturnValue(123);
    handlers.clean_caches = () => ({ ...found, errors: ["x: busy"] });
    emit("menu://clean-all");
    await flush();
    expect(status()).toBe("freed 2.0 KB, with errors");

    vi.spyOn(Date, "now").mockReturnValue(456);
    handlers.clean_caches = () => ({ ...found, paths: [], bytes: 0 });
    emit("menu://clean-all");
    await flush();
    expect(status()).toBe("nothing removed");
  });

  it("shows a failed clean", async () => {
    m.ask.mockResolvedValueOnce(true);
    await cleanFrom({
      clean_scan: () => found,
      clean_caches: () => {
        throw "disk error";
      },
    });
    expect(output().innerHTML).toBe('<span class="stderr">disk error\n</span>');
    expect(status()).toBe("failed");
  });

  it("finishes quietly in the background or after its tab is gone", async () => {
    const done = deferred<unknown>();
    m.ask.mockResolvedValue(true);
    await cleanFrom({ clean_scan: () => found, clean_caches: () => done.promise });
    plan("/repo/other");
    await flush();
    done.resolve(found);
    await flush();
    expect(tabs()[0].className).toBe("run-tab succeeded");
    expect(byId("run-title").textContent).toBe("tofu plan — /repo/other");

    // Closed while cleaning (its close button is hidden, but be safe): no tab comes back.
    vi.spyOn(Date, "now").mockReturnValue(789);
    const again = deferred<unknown>();
    handlers.clean_caches = () => again.promise;
    emit("menu://clean-all");
    await flush();
    expect(tabLabels()).toEqual(["clean · repo", "plan · other", "clean · repo"]);
    closeButton(2).click();
    again.resolve(found);
    await flush();
    expect(tabLabels()).toEqual(["clean · repo", "plan · other"]);
  });

  it("cleans a folder from its context menu", async () => {
    await bootRepo({ handlers: { clean_scan: () => ({ ...found, paths: [] }) } });
    rightClick(row("envs"));
    await flush();
    menuAction("Clean .terraform Caches…");
    await flush();
    expect(invoked("clean_scan")).toEqual([{ dir: "/repo/envs" }]);
  });
});

describe("cloud settings", () => {
  it("refreshes the tree when any window changes settings", async () => {
    await boot();
    emit("cloud://changed");
    await flush();
    expect(invoked("open_root")).toEqual([]);

    m.open.mockResolvedValueOnce("/repo");
    byId("open-root").click();
    await flush();
    handlers.cloud_folders = () => ({ "/repo/envs": { shared: {}, workspace: { "aws.region": "eu-west-1" } } });
    emit("cloud://changed");
    await flush();
    expect(invoked("open_root")).toHaveLength(2);
    expect(row("envs").querySelector(".cloud-logo")!.className).toBe("cloud-logo aws");
    expect(invoked("cloud_folders").pop()).toEqual({ root: "/repo" });
  });
});

describe("windows", () => {
  it("opens no folder in a later window that wasn't given one", async () => {
    m.windowLabel = "workspace-2";
    await boot({ lastRoot: "/repo" });
    expect(invoked("open_root")).toEqual([]);
    expect(byId("welcome").hidden).toBe(false);
  });

  it("opens the folder a later window was given", async () => {
    m.windowLabel = "workspace-2";
    await boot({ handlers: { initial_root: () => ({ path: "/repo", source: "command line" }) } });
    expect(invoked("open_root")).toEqual([{ path: "/repo" }]);
  });

  it("logs a title that can't be set", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    m.setTitle.mockRejectedValue("no permission");
    await bootRepo();
    expect(error).toHaveBeenCalledWith("no permission");
  });

  it("asks before closing a window with tofu running, and stays open if declined", async () => {
    await bootRepo();
    const close = async () => {
      const ev = { preventDefault: vi.fn() };
      await closeRequested!(ev);
      return ev.preventDefault;
    };
    // Nothing running: closes without asking.
    expect(await close()).not.toHaveBeenCalled();
    expect(m.ask).not.toHaveBeenCalled();

    handlers.run_plan = () => 1;
    plan("/repo/envs/prod");
    await flush();
    m.ask.mockResolvedValueOnce(false);
    expect(await close()).toHaveBeenCalled();
    expect(m.ask).toHaveBeenLastCalledWith(
      "1 tofu run is still running in this window. Cancel and close?",
      expect.objectContaining({ okLabel: "Cancel runs and close", cancelLabel: "Keep open" }),
    );

    handlers.run_plan = () => 2;
    plan("/repo/envs");
    await flush();
    m.ask.mockResolvedValueOnce(true);
    expect(await close()).not.toHaveBeenCalled();
    expect(m.ask.mock.lastCall![0]).toBe("2 tofu runs are still running in this window. Cancel and close?");
  });

  it("logs a close handler that can't be installed", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    m.onCloseRequested.mockRejectedValue("no permission");
    await bootRepo();
    expect(error).toHaveBeenCalledWith("no permission");
  });
});

describe("finding in a run's output", () => {
  const findBar = () => byId("run-find");
  const findInput = () => findBar().querySelector<HTMLInputElement>(".find-input")!;
  const findCount = () => findBar().querySelector(".find-count")!.textContent;
  const marks = () => [...output().querySelectorAll("mark.find-hit")].map((mk) => mk.textContent);
  const findType = (s: string) => {
    findInput().value = s;
    findInput().dispatchEvent(new Event("input"));
  };

  it("opens with ⌘F and highlights matches, including new output", async () => {
    await bootRepo();
    plan("/repo/envs/prod");
    await flush();
    out(1, "\x1b[32m+ aws_s3_bucket.logs");
    out(1, "plain bucket");
    expect(findBar().hidden).toBe(true);
    expect(key("f", { metaKey: true }).defaultPrevented).toBe(true);
    expect(findBar().hidden).toBe(false);
    expect(document.activeElement).toBe(findInput());
    findType("bucket");
    expect(marks()).toEqual(["bucket", "bucket"]);
    expect(findCount()).toBe("1 of 2");
    out(1, "another bucket");
    expect(marks()).toHaveLength(3);
    expect(findCount()).toBe("1 of 3");

    // ⌘G / ⇧⌘G step through them.
    expect(key("g", { metaKey: true }).defaultPrevented).toBe(true);
    expect(findCount()).toBe("2 of 3");
    key("G", { ctrlKey: true, shiftKey: true });
    expect(findCount()).toBe("1 of 3");

    // Another run's output is searched when shown.
    handlers.run_plan = () => 2;
    plan("/repo/envs");
    await flush();
    out(2, "no match here");
    expect(findCount()).toBe("No results");
    tabs()[0].click();
    expect(marks()).toHaveLength(3);
    expect(findCount()).toBe("3 matches");

    // Closed: ⌘G is left alone.
    findInput().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
    expect(marks()).toEqual([]);
    expect(key("g", { metaKey: true }).defaultPrevented).toBe(false);
  });

  it("leaves other shortcuts, ⌥ combinations and the welcome panel alone", async () => {
    await boot();
    expect(key("f", { metaKey: true }).defaultPrevented).toBe(false);
    vi.resetModules();
    loadIndexHtml();
    await bootRepo();
    expect(key("f", { metaKey: true, altKey: true }).defaultPrevented).toBe(false);
    expect(key("f").defaultPrevented).toBe(false);
    expect(key("p", { metaKey: true, shiftKey: true }).defaultPrevented).toBe(false);
    expect(key("k", { metaKey: true }).defaultPrevented).toBe(false);
  });
});

describe("output and tab menus", () => {
  const rightClickOutput = async () => {
    const ev = rightClick(output());
    await flush();
    return ev;
  };
  const item = (text: string) => lastMenu().items.find((i) => i.text === text)!;

  it("offers nothing with no run shown", async () => {
    await bootRepo();
    expect((await rightClickOutput()).defaultPrevented).toBe(true);
    expect(m.menus).toHaveLength(0);
  });

  it("copies the selection or all the output, and finds", async () => {
    m.writeText.mockResolvedValue(undefined);
    await bootRepo({ handlers: { cancel_tofu: () => undefined } });
    plan("/repo/envs/prod");
    await flush();
    out(1, "\x1b[32mgreen line");
    out(1, "second");
    await rightClickOutput();
    expect(menuTexts()).toEqual([
      "Copy",
      "Copy All Output",
      "Select All",
      "--Separator",
      "Find…",
      "--Separator",
      "Cancel Run",
      "--Separator",
      "Copy Folder Path",
    ]);
    expect(lastMenu().popup).toHaveBeenCalled();
    // Nothing selected: nothing to copy.
    expect(item("Copy").enabled).toBe(false);
    expect(item("Copy").accelerator).toBe("CmdOrCtrl+C");
    expect(item("Copy All Output").enabled).toBe(true);

    menuAction("Copy All Output");
    await flush();
    expect(m.writeText).toHaveBeenLastCalledWith("green line\nsecond\n");

    menuAction("Select All");
    expect(document.getSelection()!.toString()).toBe("green line\nsecond\n");
    await rightClickOutput();
    expect(item("Copy").enabled).toBe(true);
    menuAction("Copy");
    await flush();
    expect(m.writeText).toHaveBeenLastCalledWith("green line\nsecond\n");

    // A selection elsewhere isn't the output's.
    document.getSelection()!.selectAllChildren(byId("root-path"));
    await rightClickOutput();
    expect(item("Copy").enabled).toBe(false);

    menuAction("Copy Folder Path");
    await flush();
    expect(m.writeText).toHaveBeenLastCalledWith("/repo/envs/prod");

    menuAction("Find…");
    expect(byId("run-find").hidden).toBe(false);

    menuAction("Cancel Run");
    expect(invoked("cancel_tofu")).toEqual([{ runId: 1 }]);
  });

  it("offers a finished run's own actions, and nothing to copy when empty", async () => {
    await bootRepo({ handlers: { discard_plan: () => undefined } });
    plan("/repo/envs/prod");
    await flush();
    exitEv(1, { hasChanges: true });
    await rightClickOutput();
    expect(item("Copy All Output").enabled).toBe(false);
    expect(menuTexts()).toContain("Apply This Plan…");
    m.ask.mockResolvedValue(false);
    menuAction("Apply This Plan…");
    await flush();
    expect(m.ask.mock.lastCall![0]).toContain("Apply this plan to\n/repo/envs/prod?");

    handlers.run_plan = () => 2;
    plan("/repo/envs");
    await flush();
    exitEv(2, { success: false, code: 1 });
    await rightClickOutput();
    expect(menuTexts().slice(-3)).toEqual(["Plan Again", "--Separator", "Copy Folder Path"]);
    handlers.run_plan = () => 3;
    menuAction("Plan Again");
    await flush();
    expect(invoked("run_plan")).toHaveLength(3);
  });

  it("reports a failed copy", async () => {
    m.writeText.mockRejectedValue("no clipboard");
    await bootRepo();
    plan("/repo/envs/prod");
    await flush();
    await rightClickOutput();
    menuAction("Copy Folder Path");
    await flush();
    expect(m.message).toHaveBeenCalledWith("no clipboard", { title: "Copy", kind: "error" });
  });

  it("manages tabs from a tab's menu", async () => {
    let id = 1;
    await bootRepo({ handlers: { run_plan: () => id++ } });
    plan("/repo/envs/prod");
    plan("/repo/envs");
    plan("/repo/empty");
    await flush();
    exitEv(1);
    exitEv(3);

    const ev = rightClick(tabs()[1]);
    await flush();
    expect(ev.defaultPrevented).toBe(true);
    expect(selectedTab()).toBe(1);
    expect(menuTexts()).toEqual([
      "Plan",
      "Cancel Run",
      "--Separator",
      "Copy Folder Path",
      "Show Folder in Files",
      "Open in Terminal",
      "Fix State Digest…",
      "Unlock State…",
      "--Separator",
      "Close Tab",
      "Close Other Tabs",
      "Close Tabs with No Changes",
    ]);
    expect(item("Close Tabs with No Changes").enabled).toBe(false);
    // Running: Cancel it first.
    expect(item("Close Tab").enabled).toBe(false);
    expect(item("Close Tab").accelerator).toBe("CmdOrCtrl+W");
    expect(item("Close Other Tabs").enabled).toBe(true);
    m.writeText.mockResolvedValue(undefined);
    menuAction("Copy Folder Path");
    await flush();
    expect(m.writeText).toHaveBeenLastCalledWith("/repo/envs");
    menuAction("Close Other Tabs");
    expect(tabLabels()).toEqual(["plan · envs"]);

    rightClick(tabs()[0]);
    await flush();
    expect(item("Close Other Tabs").enabled).toBe(false);
    exitEv(2);
    rightClick(tabs()[0]);
    await flush();
    expect(item("Close Tab").enabled).toBe(true);
    menuAction("Close Tab");
    expect(tabLabels()).toEqual([]);
  });

  it("plans a module's tab from its menu", async () => {
    let id = 1;
    await bootRepo({ handlers: { run_plan: () => id++ } });
    plan("/repo/envs/prod");
    await flush();
    const planItem = () => lastMenu().items.find((i) => i.text === "Plan")!;
    // Running: plan once it has finished.
    rightClick(tabs()[0]);
    await flush();
    expect(planItem().enabled).toBe(false);

    exitEv(1, { hasChanges: true });
    rightClick(tabs()[0]);
    await flush();
    expect(menuTexts().slice(0, 3)).toEqual(["Plan", "Apply This Plan…", "--Separator"]);
    expect(planItem().enabled).toBe(true);
    menuAction("Plan");
    await flush();
    expect(invoked("run_plan")).toEqual([{ dir: "/repo/envs/prod" }, { dir: "/repo/envs/prod" }]);
    // The folder keeps its one tab.
    expect(tabLabels()).toEqual(["plan · envs/prod"]);

    // A failed tab has Plan Again instead.
    exitEv(2, { success: false, code: 1 });
    rightClick(tabs()[0]);
    await flush();
    expect(menuTexts()).toContain("Plan Again");
    expect(menuTexts()).not.toContain("Plan");
  });

  it("plans from an import's tab, but not from a clean tab", async () => {
    m.ask.mockResolvedValue(true);
    await bootRepo({
      handlers: {
        run_plan: () => 5,
        clean_scan: () => ({ paths: ["/repo/a/.terraform"], dirs: 1, bytes: 1, errors: [] }),
        clean_caches: () => ({ paths: [], dirs: 0, bytes: 0, errors: [] }),
      },
    });
    emit("menu://clean-all");
    await flush();
    rightClick(tabs()[0]);
    await flush();
    expect(menuTexts()).not.toContain("Plan");

    handlers.run_import = () => 9;
    m.openImportDialog.mockResolvedValueOnce({ address: "a.b", id: "x", vars: [] });
    row("envs").click();
    await flush();
    rightClick(row("prod"));
    await flush();
    menuAction("Import…");
    await flush();
    exitEv(9);
    rightClick(tabs()[1]);
    await flush();
    menuAction("Plan");
    await flush();
    expect(invoked("run_plan")).toEqual([{ dir: "/repo/envs/prod" }]);
    expect(tabLabels()).toEqual(["clean · repo", "import · envs/prod", "plan · envs/prod"]);
  });

  it("closes the tabs whose plan or apply had no changes", async () => {
    let id = 1;
    await bootRepo({ handlers: { run_plan: () => id++ } });
    plan("/repo/envs/prod");
    plan("/repo/envs");
    plan("/repo/empty");
    plan("/repo/envs/dev");
    await flush();
    exitEv(1, { hasChanges: false });
    exitEv(2, { hasChanges: true });
    exitEv(3, { success: false, code: 1, hasChanges: false });
    // 4 still running.

    rightClick(tabs()[1]);
    await flush();
    expect(item("Close Tabs with No Changes").enabled).toBe(true);
    menuAction("Close Tabs with No Changes");
    expect(tabLabels()).toEqual(["plan · envs", "plan · empty", "plan · envs/dev"]);

    rightClick(tabs()[0]);
    await flush();
    expect(item("Close Tabs with No Changes").enabled).toBe(false);
  });

  it("shows a run's folder in the tree", async () => {
    await bootRepo();
    plan("/repo/envs/prod");
    await flush();
    const scrolled = vi.spyOn(Element.prototype, "scrollIntoView");
    rightClick(tabs()[0]);
    await flush();
    menuAction("Show Folder in Files");
    await flush();
    expect(m.showFiles).toHaveBeenCalled();
    // Its folders open, it selected.
    expect(treeLabels()).toEqual(["/repo", "envs", "prod", "common.tfvars", "empty", "broken", "README.md"]);
    expect(row("prod").classList.contains("selected")).toBe(true);
    expect(scrolled).toHaveBeenCalledWith({ block: "center" });
  });

  it("can't show a folder outside the opened one, or one that's gone", async () => {
    let id = 1;
    await bootRepo({ handlers: { run_plan: () => id++ } });
    plan("/elsewhere");
    plan("/repo/gone/away");
    await flush();
    rightClick(tabs()[0]);
    await flush();
    menuAction("Show Folder in Files");
    await flush();
    expect(m.showFiles).not.toHaveBeenCalled();

    rightClick(tabs()[1]);
    await flush();
    menuAction("Show Folder in Files");
    await flush();
    expect(m.showFiles).toHaveBeenCalled();
    expect(document.querySelector("#tree .tree-row.selected")).toBeNull();
  });
});

describe("open in terminal", () => {
  it("opens a terminal at a folder, a file's folder, or a tab's folder", async () => {
    await bootRepo({ handlers: { open_terminal: () => undefined } });
    row("envs").click();
    await flush();
    rightClick(row("envs"));
    await flush();
    menuAction("Open in Terminal");
    await flush();
    rightClick(row("README.md"));
    await flush();
    menuAction("Open in Terminal");
    await flush();
    plan("/repo/envs/prod");
    await flush();
    rightClick(tabs()[0]);
    await flush();
    menuAction("Open in Terminal");
    await flush();
    expect(invoked("open_terminal")).toEqual([{ path: "/repo/envs" }, { path: "/repo" }, { path: "/repo/envs/prod" }]);
    expect(m.message).not.toHaveBeenCalled();
  });

  it("says why a terminal couldn't open", async () => {
    await bootRepo({
      handlers: {
        open_terminal: () => {
          throw "Couldn't find a terminal to open in /repo";
        },
      },
    });
    rightClick(row("/repo"));
    await flush();
    menuAction("Open in Terminal");
    await flush();
    expect(m.message).toHaveBeenCalledWith("Couldn't find a terminal to open in /repo", {
      title: "Open in Terminal",
      kind: "error",
    });
  });
});

describe("tree menu copy and open", () => {
  it("opens a file and copies paths", async () => {
    m.writeText.mockResolvedValue(undefined);
    await bootRepo({ handlers: { open_file_editor: () => undefined } });
    rightClick(row("README.md"));
    await flush();
    menuAction("Open");
    await flush();
    expect(invoked("open_file_editor")).toEqual([{ path: "/repo/README.md" }]);
    menuAction("Copy Path");
    await flush();
    expect(m.writeText).toHaveBeenLastCalledWith("/repo/README.md");
    menuAction("Copy Relative Path");
    await flush();
    expect(m.writeText).toHaveBeenLastCalledWith("README.md");

    rightClick(row("/repo"));
    await flush();
    menuAction("Copy Relative Path");
    await flush();
    expect(m.writeText).toHaveBeenLastCalledWith(".");
  });
});

describe("finding files", () => {
  const findInput = () => byId<HTMLInputElement>("file-find-input");
  const findType = async (s: string) => {
    findInput().value = s;
    findInput().dispatchEvent(new Event("input"));
    await flush();
  };
  const enter = () => findInput().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", cancelable: true }));
  const items = [
    { rel: "envs", path: "/repo/envs", isDir: true },
    { rel: "envs/prod", path: "/repo/envs/prod", isDir: true },
    { rel: "envs/prod/main.tf", path: "/repo/envs/prod/main.tf", isDir: false },
  ];
  const finders = (extra: Record<string, Handler> = {}) => ({
    find_files: () => ({ items, truncated: false }),
    find_in_files: () => ({ matches: [{ rel: "envs/prod/main.tf", path: "/repo/envs/prod/main.tf", line: 4, text: "bucket" }], filesSearched: 1, truncated: false }),
    open_file_editor: () => undefined,
    ...extra,
  });

  it("goes to a file with ⌘P, opening it in its editor", async () => {
    await bootRepo({ handlers: finders() });
    expect(key("p", { metaKey: true }).defaultPrevented).toBe(true);
    expect(m.showFiles).toHaveBeenCalled();
    expect(document.activeElement).toBe(findInput());
    await findType("main");
    expect(invoked("find_files")).toEqual([{ root: "/repo" }]);
    enter();
    await flush();
    expect(invoked("open_file_editor")).toEqual([{ path: "/repo/envs/prod/main.tf" }]);
  });

  it("shows a folder in the tree", async () => {
    await bootRepo({ handlers: finders() });
    await findType("envs/pr");
    enter();
    await flush();
    expect(byId("tree").hidden).toBe(false);
    expect(row("prod").classList.contains("selected")).toBe(true);
  });

  it("finds text with ⇧⌘F and opens the file at the line", async () => {
    await bootRepo({ handlers: finders() });
    expect(key("f", { metaKey: true, shiftKey: true }).defaultPrevented).toBe(true);
    expect(findInput().placeholder).toBe("Find in files (⇧⌘F)");
    await findType("bucket");
    enter();
    await flush();
    expect(invoked("find_in_files")).toEqual([{ root: "/repo", query: "bucket", caseSensitive: false }]);
    enter();
    await flush();
    expect(invoked("open_file_editor")).toEqual([{ path: "/repo/envs/prod/main.tf", line: 4 }]);
  });

  it("lists files again when they change or on refresh, and starts over for another folder", async () => {
    m.open.mockResolvedValue("/other");
    await bootRepo({ handlers: finders() });
    await findType("main");
    emit("workspace://changed", { structure: true });
    await flush();
    expect(invoked("find_files")).toHaveLength(2);
    byId("refresh-tree").click();
    await flush();
    expect(invoked("find_files")).toHaveLength(3);
    byId("open-root").click();
    await flush();
    expect(findInput().value).toBe("");
  });
});

describe("Plan All", () => {
  const mod = (rel: string) => ({ path: `/repo/${rel}`, rel, dependsOn: [] });
  /** Answer the confirmation, then right-click `label` and choose Plan All. */
  async function planAllFrom(label: string, ok = true) {
    m.ask.mockResolvedValueOnce(ok);
    rightClick(row(label));
    await flush();
    menuAction("Plan All Below…");
    await flush();
  }
  /** run_plan hands out ids 1, 2, 3... */
  const counting = () => {
    let id = 0;
    return () => ++id;
  };

  it("is offered for folders only", async () => {
    await bootRepo();
    rightClick(row("README.md"));
    await flush();
    expect(menuTexts()).not.toContain("Plan All Below…");
  });

  it("reports a failed scan, or nothing to plan, without asking", async () => {
    await bootRepo({
      handlers: {
        plan_all_scan: () => {
          throw "/repo/envs is not a directory";
        },
      },
    });
    await planAllFrom("envs");
    expect(m.message).toHaveBeenLastCalledWith("/repo/envs is not a directory", { title: "Plan All", kind: "error" });

    handlers.plan_all_scan = () => [];
    await planAllFrom("envs");
    expect(m.message).toHaveBeenLastCalledWith("No OpenTofu folders (with a main.tf) at or below\n/repo/envs", { title: "Plan All" });
    expect(m.ask).not.toHaveBeenCalled();
    expect(invoked("run_plan")).toEqual([]);
    m.ask.mockReset();
  });

  it("plans nothing when the confirmation is cancelled", async () => {
    await bootRepo({ handlers: { plan_all_scan: () => [mod("envs/prod")] } });
    await planAllFrom("envs", false);
    expect(invoked("plan_all_scan")).toEqual([{ dir: "/repo/envs" }]);
    expect(m.ask.mock.lastCall![0]).toBe(
      "Plan 1 folder at or below\nenvs?\n\n1. envs/prod\n\nThey are planned one at a time, each in its own tab. Nothing is applied.",
    );
    expect(invoked("run_plan")).toEqual([]);
  });

  it("lists at most 15 folders in the confirmation", async () => {
    const many = Array.from({ length: 17 }, (_, i) => mod(`m${String(i).padStart(2, "0")}`));
    await bootRepo({ handlers: { plan_all_scan: () => many } });
    await planAllFrom("/repo", false);
    const text = m.ask.mock.lastCall![0] as string;
    expect(text.startsWith("Plan 17 folders at or below\nrepo?\n\n1. m00\n")).toBe(true);
    expect(text).toContain("15. m14\n…and 2 more\n\n");
    expect(text).not.toContain("m15");
  });

  it("plans each folder in turn, showing only the first", async () => {
    await bootRepo({ handlers: { plan_all_scan: () => [mod("net"), mod("app"), mod("db")], run_plan: counting() } });
    await planAllFrom("/repo");
    expect(invoked("run_plan")).toEqual([{ dir: "/repo/net" }]);
    expect(tabLabels()).toEqual(["plan · net"]);
    expect(status()).toBe("running… · plan all 1 of 3");

    exitEv(1, { hasChanges: true });
    await flush();
    expect(invoked("run_plan")).toEqual([{ dir: "/repo/net" }, { dir: "/repo/app" }]);
    expect(tabLabels()).toEqual(["plan · net", "plan · app"]);
    expect(selectedTab()).toBe(0);
    expect(status()).not.toContain("plan all");
    tabs()[1].click();
    expect(status()).toBe("running… · plan all 2 of 3");

    // A failed plan doesn't stop the rest.
    exitEv(2, { success: false, code: 1 });
    await flush();
    expect(invoked("run_plan")).toHaveLength(3);
    exitEv(3);
    await flush();
    expect(tabLabels()).toEqual(["plan · net", "plan · app", "plan · db"]);
    expect(invoked("run_plan")).toHaveLength(3);
    tabs()[2].click();
    expect(status()).not.toContain("plan all");
  });

  it("moves on when a folder's plan can't start", async () => {
    let calls = 0;
    await bootRepo({
      handlers: {
        plan_all_scan: () => [mod("a"), mod("b")],
        run_plan: () => {
          if (++calls === 1) throw "no tofu";
          return 7;
        },
      },
    });
    await planAllFrom("/repo");
    expect(invoked("run_plan")).toEqual([{ dir: "/repo/a" }, { dir: "/repo/b" }]);
    expect(tabLabels()).toEqual(["plan · a", "plan · b"]);
  });

  it("waits for a folder that is busy, without bringing its tab forward", async () => {
    await bootRepo({ handlers: { plan_all_scan: () => [mod("a"), mod("b")], run_plan: counting() } });
    plan("/repo/b");
    await flush();
    plan("/repo/x");
    await flush();
    expect(selectedTab()).toBe(1);

    await planAllFrom("/repo");
    expect(invoked("run_plan").map((a) => a!.dir)).toEqual(["/repo/b", "/repo/x", "/repo/a"]);
    expect(selectedTab()).toBe(2);
    exitEv(3);
    await flush();
    // b is still running: its plan waits, and its tab stays behind.
    expect(invoked("run_plan")).toHaveLength(3);
    expect(selectedTab()).toBe(2);
    tabs()[0].click();
    expect(status()).toBe("running… · plan queued · plan all 2 of 2");

    exitEv(1);
    await flush();
    expect(invoked("run_plan").map((a) => a!.dir)).toEqual(["/repo/b", "/repo/x", "/repo/a", "/repo/b"]);
    exitEv(4);
    await flush();
    expect(invoked("run_plan")).toHaveLength(4);
  });

  it("adds only new folders to one already going", async () => {
    await bootRepo({ handlers: { plan_all_scan: () => [mod("a"), mod("b")], run_plan: counting() } });
    await planAllFrom("/repo");
    handlers.plan_all_scan = () => [mod("a"), mod("b"), mod("c")];
    await planAllFrom("/repo");
    expect(invoked("run_plan")).toHaveLength(1);
    expect(status()).toBe("running… · plan all 1 of 3");
    for (const id of [1, 2, 3]) {
      exitEv(id);
      await flush();
    }
    expect(invoked("run_plan").map((a) => a!.dir)).toEqual(["/repo/a", "/repo/b", "/repo/c"]);
  });

  it("stops after the folder whose run is cancelled", async () => {
    await bootRepo({
      handlers: { plan_all_scan: () => [mod("a"), mod("b"), mod("c")], run_plan: counting(), cancel_tofu: () => undefined },
    });
    await planAllFrom("/repo");
    byId("run-cancel").click();
    expect(invoked("cancel_tofu")).toEqual([{ runId: 1 }]);
    expect(status()).toBe("running… · plan all 1 of 1");
    exitEv(1, { cancelled: true, success: false });
    await flush();
    expect(invoked("run_plan")).toHaveLength(1);

    // Cancelling a run outside a Plan All leaves the next one alone.
    handlers.plan_all_scan = () => [mod("c")];
    plan("/repo/x");
    await flush();
    await planAllFrom("/repo");
    tabs()[1].click();
    byId("run-cancel").click();
    tabs()[2].click();
    expect(status()).toBe("running… · plan all 1 of 1");
  });
});
