/**
 * Rows scroll underneath these headers, so the header's own background stays
 * opaque and square. Hover, drop and menu states tint the rounded layer above
 * it with `before:` classes; a translucent `bg-*` on the header itself would
 * let the rows show through.
 */
export const SIDEBAR_STICKY_HEADER_CLASS =
  "sticky bg-sidebar before:pointer-events-none before:absolute before:inset-0 before:-z-10 before:rounded-[10px]";
