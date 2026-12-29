/** Shortens the parent path first, so the folder's own name stays readable. */
export function FolderPathText({ path }: { path: string }) {
  const nameStart =
    Math.max(
      path.lastIndexOf("/", path.length - 2),
      path.lastIndexOf("\\", path.length - 2),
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
