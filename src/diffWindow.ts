// Entry point of a diff window (diff.html). Which commits to compare is set
// by the backend before the page loads (src-tauri/src/diff_window.rs).

import { mountDiffView, type DiffTarget } from "./diffView";
import { initSystemColors } from "./systemColors";

declare global {
  interface Window {
    /** The range, and the label of the workspace window it was opened from. */
    __GESTALT_DIFF__?: DiffTarget & { owner?: string };
  }
}

document.documentElement.dataset.platform = navigator.userAgent.includes("Mac") ? "mac" : "other";
initSystemColors();
const target = window.__GESTALT_DIFF__;
if (target) void mountDiffView(document.body, { from: target.from, to: target.to });
