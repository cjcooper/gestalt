import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({ mountDiffView: vi.fn(), initSystemColors: vi.fn() }));
vi.mock("./diffView", () => ({ mountDiffView: m.mountDiffView }));
vi.mock("./systemColors", () => ({ initSystemColors: m.initSystemColors }));

beforeEach(() => {
  vi.resetModules();
  m.mountDiffView.mockReset();
  m.initSystemColors.mockReset();
  delete window.__GESTALT_DIFF__;
  delete document.documentElement.dataset.platform;
});

describe("diff window entry", () => {
  it("shows the range the backend named", async () => {
    window.__GESTALT_DIFF__ = { owner: "workspace-2", from: "abcd", to: "ef01" };
    await import("./diffWindow");
    expect(m.initSystemColors).toHaveBeenCalled();
    expect(m.mountDiffView).toHaveBeenCalledWith(document.body, { from: "abcd", to: "ef01" });
    expect(document.documentElement.dataset.platform).toBe("other");
  });

  it("does nothing without one, and knows macOS", async () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (Macintosh)");
    await import("./diffWindow");
    expect(m.mountDiffView).not.toHaveBeenCalled();
    expect(document.documentElement.dataset.platform).toBe("mac");
  });
});
