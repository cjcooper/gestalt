// App settings, kept in localStorage, and the Settings window (⌘,).

import { invoke } from "@tauri-apps/api/core";

/** The `gestalt` command's link on the PATH (`cli_install.rs`). */
export interface CliStatus {
  /** Whether this app can install it (macOS, with the command bundled). */
  available: boolean;
  link: string;
  state: "missing" | "installed" | "stale" | "blocked";
  target: string | null;
}

export interface Settings {
  /** File editor: save when it closes or loses focus, instead of asking. */
  autoSave: boolean;
}

const KEY = "gestalt.settings";
const DEFAULTS: Settings = { autoSave: true };

export function getSettings(): Settings {
  let stored: unknown = null;
  try {
    stored = JSON.parse(localStorage.getItem(KEY) ?? "null");
  } catch {
    /* storage unavailable or corrupt: defaults */
  }
  const s = { ...DEFAULTS };
  if (stored && typeof stored === "object") {
    const autoSave = (stored as Record<string, unknown>).autoSave;
    if (typeof autoSave === "boolean") s.autoSave = autoSave;
  }
  return s;
}

export function updateSettings(patch: Partial<Settings>) {
  try {
    localStorage.setItem(KEY, JSON.stringify({ ...getSettings(), ...patch }));
  } catch {
    /* storage unavailable */
  }
}

/** Show the Settings window; changes apply as soon as they're made. */
export function openSettings() {
  const existing = document.querySelector<HTMLDialogElement>("dialog.settings");
  if (existing) {
    existing.querySelector<HTMLElement>("input")?.focus();
    return;
  }
  const dialog = document.createElement("dialog");
  dialog.className = "modal settings";
  dialog.innerHTML = `
    <header class="modal-header"><h2>Settings</h2></header>
    <div class="modal-body">
      <section>
        <h3>File editor</h3>
        <label class="check"><input type="checkbox" name="autoSave" /> Save automatically</label>
        <p class="hint">Save changes when you close the editor or click away from it. When off, press ⌘S or click Save, and closing with unsaved changes asks first.</p>
      </section>
      <section class="cli" hidden>
        <h3>Command line</h3>
        <p class="hint">Open folders from a terminal with <code>gestalt ~/src/infra</code>, or <code>gestalt</code> for the current folder.</p>
        <div class="cli-row"><span class="cli-status"></span><span class="spacer"></span><button type="button" class="cli-action"></button></div>
        <p class="cli-error error" hidden></p>
      </section>
    </div>
    <footer class="modal-footer"><span class="spacer"></span><button type="button" class="primary">Done</button></footer>`;
  const autoSave = dialog.querySelector<HTMLInputElement>("input[name=autoSave]")!;
  autoSave.checked = getSettings().autoSave;
  autoSave.onchange = () => updateSettings({ autoSave: autoSave.checked });
  void showCli(dialog.querySelector<HTMLElement>("section.cli")!);

  const close = () => {
    dialog.close();
    dialog.remove();
  };
  dialog.querySelector<HTMLButtonElement>("button.primary")!.onclick = close;
  dialog.addEventListener("cancel", (ev) => {
    ev.preventDefault();
    close();
  });
  // Click on the backdrop.
  dialog.addEventListener("click", (ev) => {
    if (ev.target === dialog) close();
  });
  document.body.append(dialog);
  dialog.showModal();
  autoSave.focus();
}

/** What the Command line section says, and its button (none: nothing to do). */
export function cliText(s: CliStatus): { status: string; action: string | null } {
  switch (s.state) {
    case "installed":
      return { status: `Installed at ${s.link}.`, action: "Uninstall" };
    case "stale":
      return { status: `${s.link} runs another copy of Gestalt.`, action: "Update" };
    case "blocked":
      return { status: `${s.link} is another command. Move it away to install Gestalt's.`, action: null };
    default:
      return { status: "Not installed.", action: "Install gestalt Command" };
  }
}

/** Fill the Command line section, if this app can install the command. */
async function showCli(section: HTMLElement) {
  const statusEl = section.querySelector<HTMLElement>(".cli-status")!;
  const button = section.querySelector<HTMLButtonElement>(".cli-action")!;
  const errorEl = section.querySelector<HTMLElement>(".cli-error")!;
  const render = (s: CliStatus) => {
    const { status, action } = cliText(s);
    statusEl.textContent = status;
    button.hidden = action === null;
    button.textContent = action ?? "";
    button.onclick = () => void change(s.state === "installed" ? "cli_uninstall" : "cli_install");
  };
  const change = async (cmd: "cli_install" | "cli_uninstall") => {
    button.disabled = true;
    errorEl.hidden = true;
    try {
      render(await invoke<CliStatus>(cmd));
    } catch (e) {
      errorEl.textContent = String(e);
      errorEl.hidden = false;
    } finally {
      button.disabled = false;
    }
  };
  try {
    const s = await invoke<CliStatus>("cli_status");
    if (!s.available) return;
    render(s);
    section.hidden = false;
  } catch {
    /* not offered */
  }
}
