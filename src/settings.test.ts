import { beforeEach, describe, expect, it, vi } from "vitest";
import { deferred, flush } from "./testing/dom";

const tauri = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: tauri.invoke }));

import { type CliStatus, cliText, getSettings, openSettings, updateSettings } from "./settings";

const dialog = () => document.querySelector<HTMLDialogElement>("dialog.settings");
const checkbox = () => dialog()!.querySelector<HTMLInputElement>("input[name=autoSave]")!;

beforeEach(() => {
  tauri.invoke.mockReset();
  tauri.invoke.mockResolvedValue({ available: false });
  localStorage.clear();
  document.body.replaceChildren();
});

describe("settings storage", () => {
  it("defaults to saving automatically", () => {
    expect(getSettings()).toEqual({ autoSave: true });
  });

  it("stores and reads back changes", () => {
    updateSettings({ autoSave: false });
    expect(getSettings()).toEqual({ autoSave: false });
    expect(JSON.parse(localStorage.getItem("gestalt.settings")!)).toEqual({ autoSave: false });
    updateSettings({});
    expect(getSettings().autoSave).toBe(false);
  });

  it("ignores corrupt or wrongly typed values", () => {
    localStorage.setItem("gestalt.settings", "{not json");
    expect(getSettings()).toEqual({ autoSave: true });
    localStorage.setItem("gestalt.settings", '{"autoSave":"no"}');
    expect(getSettings()).toEqual({ autoSave: true });
    localStorage.setItem("gestalt.settings", "42");
    expect(getSettings()).toEqual({ autoSave: true });
  });

  it("survives storage being unavailable", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("denied");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("denied");
    });
    expect(getSettings()).toEqual({ autoSave: true });
    expect(() => updateSettings({ autoSave: false })).not.toThrow();
  });
});

describe("openSettings", () => {
  it("shows the current value and saves changes immediately", () => {
    updateSettings({ autoSave: false });
    openSettings();
    expect(dialog()!.open).toBe(true);
    expect(checkbox().checked).toBe(false);
    expect(document.activeElement).toBe(checkbox());

    checkbox().click();
    expect(getSettings().autoSave).toBe(true);
    dialog()!.querySelector<HTMLButtonElement>("button.primary")!.click();
    expect(dialog()).toBeNull();
  });

  it("opens only once, focusing the existing window", () => {
    openSettings();
    checkbox().blur();
    openSettings();
    expect(document.querySelectorAll("dialog.settings")).toHaveLength(1);
    expect(document.activeElement).toBe(checkbox());
  });

  it("closes on Esc or a click on the backdrop, not inside", () => {
    openSettings();
    const cancel = new Event("cancel", { cancelable: true });
    dialog()!.dispatchEvent(cancel);
    expect(cancel.defaultPrevented).toBe(true);
    expect(dialog()).toBeNull();

    openSettings();
    dialog()!.querySelector("section")!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(dialog()).not.toBeNull();
    dialog()!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(dialog()).toBeNull();
  });
});

describe("Command line section", () => {
  const LINK = "/usr/local/bin/gestalt";
  const st = (state: CliStatus["state"], available = true): CliStatus => ({ available, link: LINK, state, target: null });
  const section = () => dialog()!.querySelector<HTMLElement>("section.cli")!;
  const button = () => section().querySelector<HTMLButtonElement>(".cli-action")!;
  const statusText = () => section().querySelector(".cli-status")!.textContent;
  const error = () => section().querySelector<HTMLElement>(".cli-error")!;

  it("describes each state", () => {
    expect(cliText(st("missing"))).toEqual({ status: "Not installed.", action: "Install gestalt Command" });
    expect(cliText(st("installed"))).toEqual({ status: `Installed at ${LINK}.`, action: "Uninstall" });
    expect(cliText(st("stale")).action).toBe("Update");
    expect(cliText(st("blocked"))).toEqual({ status: expect.stringContaining("another command"), action: null });
  });

  it("is hidden where the command can't be installed", async () => {
    openSettings();
    await flush();
    expect(tauri.invoke).toHaveBeenCalledWith("cli_status");
    expect(section().hidden).toBe(true);

    document.body.replaceChildren();
    tauri.invoke.mockRejectedValueOnce("no such command");
    openSettings();
    await flush();
    expect(section().hidden).toBe(true);
  });

  it("installs and uninstalls, showing failures", async () => {
    tauri.invoke.mockResolvedValueOnce(st("missing"));
    openSettings();
    await flush();
    expect(section().hidden).toBe(false);
    expect(statusText()).toBe("Not installed.");

    const pending = deferred<CliStatus>();
    tauri.invoke.mockReturnValueOnce(pending.promise);
    button().click();
    expect(tauri.invoke).toHaveBeenLastCalledWith("cli_install");
    expect(button().disabled).toBe(true);
    pending.resolve(st("installed"));
    await flush();
    expect(button().disabled).toBe(false);
    expect(statusText()).toBe(`Installed at ${LINK}.`);
    expect(button().textContent).toBe("Uninstall");

    tauri.invoke.mockRejectedValueOnce("Cancelled.");
    button().click();
    await flush();
    expect(tauri.invoke).toHaveBeenLastCalledWith("cli_uninstall");
    expect(error().hidden).toBe(false);
    expect(error().textContent).toBe("Cancelled.");
    expect(button().textContent).toBe("Uninstall");

    tauri.invoke.mockResolvedValueOnce(st("blocked"));
    button().click();
    await flush();
    expect(error().hidden).toBe(true);
    expect(button().hidden).toBe(true);
  });

  it("updates a link to another copy", async () => {
    tauri.invoke.mockResolvedValueOnce(st("stale"));
    openSettings();
    await flush();
    tauri.invoke.mockResolvedValueOnce(st("installed"));
    button().click();
    expect(tauri.invoke).toHaveBeenLastCalledWith("cli_install");
  });
});
