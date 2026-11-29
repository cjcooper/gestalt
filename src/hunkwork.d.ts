// Types for the parts of Hunkwork's web package (plain JS, no types of its
// own) that the diff window uses. See node_modules/@afitzgerald/hunkwork-web.

declare module "@afitzgerald/hunkwork-web" {
  export interface PatchFile {
    path: string;
    /** The hunks, from the first `@@` line on. */
    patch: string | null;
    status?: string;
    binary?: boolean;
    previousPath?: string | null;
  }
  export interface RenderOptions {
    split?: boolean;
    wrap?: boolean;
    highlightsSyntax?: boolean;
    hideWhitespace?: boolean;
    pinHunks?: boolean;
    maxLines?: number;
    emptyMessage?: string;
  }
  /** Markup for one file's diff; patch text is escaped. */
  export function renderPatch(file: PatchFile, options?: RenderOptions): string;
  /** Folders before files at each level, names in natural order. */
  export function fileOrder<T extends { path: string }>(files: T[]): T[];
  export type FileTreeRow<T> =
    | { file: T; depth: number; directory?: undefined }
    | { directory: string; name: string; depth: number; collapsed: boolean; file?: undefined };
  /** Pass files in fileOrder; single-child folders are merged ("a/b"). */
  export function fileTreeRows<T extends { path: string }>(
    files: T[],
    options?: { flat?: boolean; collapsed?: Set<string> },
  ): FileTreeRow<T>[];
}
