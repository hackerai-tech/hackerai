"use client";

import { Copy, Download, FolderSearch } from "lucide-react";
import type { RefObject } from "react";
import { toast } from "sonner";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { PointMenu, type MenuPoint } from "@/components/ui/task-context-menu";
import { revealFileInDir } from "@/app/hooks/useTauri";
import { WORKSPACE_DOWNLOAD_LIMIT } from "@/lib/sandbox/workspace-limits";
import type { WorkspaceEntry } from "@/lib/sandbox/workspace-files";

export type WorkspaceFileMenuTarget = {
  point: MenuPoint;
  entry: WorkspaceEntry;
  /** Path relative to the workspace root, as the Files API uses it. */
  path: string;
  returnFocusRef?: RefObject<HTMLElement | null>;
};

/**
 * Absolute path of a listed file under a POSIX workspace root, or null when
 * either part could point outside that root.
 */
export function resolveWorkspaceFilePath(
  root: string | undefined,
  relativePath: string,
): string | null {
  if (!root || !root.startsWith("/") || root.includes("\0")) return null;
  const segments = relativePath.split("/");
  if (
    segments.some(
      (segment) =>
        segment === "" ||
        segment === "." ||
        segment === ".." ||
        segment.includes("\0"),
    )
  ) {
    return null;
  }
  const base = root.split("/");
  if (base.some((segment) => segment === "." || segment === "..")) return null;
  return `${root.replace(/\/+$/, "")}/${relativePath}`;
}

const revealLabel = () =>
  typeof navigator !== "undefined" && /Mac/i.test(navigator.userAgent)
    ? "Reveal in Finder"
    : "Show in folder";

export function WorkspaceFileMenu({
  target,
  onClose,
  root,
  revealOnThisDevice,
  busy,
  onDownload,
}: {
  target: WorkspaceFileMenuTarget | null;
  onClose: () => void;
  /** The listing's root, when the Files API reported one. */
  root?: string;
  /** True only when the listed workspace is positively this Desktop. */
  revealOnThisDevice: boolean;
  busy: boolean;
  /** The panel's existing checked download, including size limits. */
  onDownload: (entry: WorkspaceEntry, path: string) => void;
}) {
  const absolutePath = target
    ? resolveWorkspaceFilePath(root, target.path)
    : null;
  return (
    <PointMenu
      point={target?.point ?? null}
      onClose={onClose}
      returnFocusRef={target?.returnFocusRef}
      className="min-w-52"
      label={target ? `File options for ${target.entry.name}` : undefined}
    >
      {target ? (
        <>
          <DropdownMenuItem
            onSelect={() => {
              void Promise.resolve()
                .then(() =>
                  navigator.clipboard.writeText(absolutePath ?? target.path),
                )
                .then(() => toast.success("Path copied"))
                .catch(() => toast.error("Couldn’t copy the path"));
            }}
          >
            <Copy aria-hidden="true" />
            Copy path
          </DropdownMenuItem>
          <DropdownMenuItem
            disabled={busy || target.entry.size > WORKSPACE_DOWNLOAD_LIMIT}
            onSelect={() => onDownload(target.entry, target.path)}
          >
            <Download aria-hidden="true" />
            Download
          </DropdownMenuItem>
          {revealOnThisDevice && absolutePath ? (
            <DropdownMenuItem
              onSelect={() => void revealFileInDir(absolutePath)}
            >
              <FolderSearch aria-hidden="true" />
              {revealLabel()}
            </DropdownMenuItem>
          ) : null}
        </>
      ) : null}
    </PointMenu>
  );
}
