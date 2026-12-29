/** Shortens the parent path first, so the folder's own name stays readable. */
export function FolderPathText({ path }: { path: string }) {
  // A backslash separates folders on Windows only. Elsewhere it can be in a name.
  const isWindowsPath = /^(?:[a-z]:|\\\\)/i.test(path);
  const nameStart =
    Math.max(
      path.lastIndexOf("/", path.length - 2),
      isWindowsPath ? path.lastIndexOf("\\", path.length - 2) : -1,
    ) + 1;
  return (
    <span className="flex min-w-0 flex-1 font-mono text-xs" title={path}>
      <span className="sr-only">{path}</span>
      <span aria-hidden="true" className="truncate">
        {path.slice(0, nameStart)}
      </span>
      <span aria-hidden="true" className="max-w-full shrink-0 truncate">
        {path.slice(nameStart)}
      </span>
    </span>
  );
}
