// Keep the help panel, tooltips, and handlers on the same bindings.
export const SHORTCUTS = {
  shortcuts: { label: "Keyboard shortcuts", key: "/", mod: true },
  newTask: { label: "New task", key: "o", mod: true, shift: true },
  search: { label: "Search tasks", key: "k", mod: true },
  sidebar: { label: "Toggle sidebar", key: "s", mod: true, shift: true },
  settings: { label: "Settings", key: ",", mod: true },
  previousTask: { label: "Previous task", key: "[", mod: true },
  nextTask: { label: "Next task", key: "]", mod: true },
  find: { label: "Find in task", key: "f", mod: true },
  findNext: { label: "Next match", key: "g", mod: true },
  findPrevious: { label: "Previous match", key: "g", mod: true, shift: true },
  send: { label: "Send message", key: "Enter" },
  newline: { label: "Insert new line", key: "Enter", shift: true },
  stop: { label: "Stop response", key: "Escape" },
} as const;

export type ShortcutId = keyof typeof SHORTCUTS;
type Binding = { key: string; mod?: boolean; shift?: boolean };

export function shortcutKeys(id: ShortcutId, isMac: boolean): string[] {
  const binding: Binding = SHORTCUTS[id];
  return [
    ...(binding.mod ? [isMac ? "⌘" : "Ctrl"] : []),
    ...(binding.shift ? [isMac ? "⇧" : "Shift"] : []),
    binding.key === "Escape"
      ? "Esc"
      : binding.key === "Enter"
        ? "Enter"
        : binding.key.toUpperCase(),
  ];
}

export function isMacPlatform(): boolean {
  return (
    typeof navigator !== "undefined" &&
    /mac|iphone|ipad/i.test(navigator.platform || navigator.userAgent)
  );
}

export function formatShortcut(id: ShortcutId, isMac: boolean): string {
  return shortcutKeys(id, isMac).join(isMac ? "" : "+");
}

export function spokenShortcutKey(key: string): string {
  const names: Record<string, string> = {
    "⌘": "Command",
    "⇧": "Shift",
    Ctrl: "Control",
    "/": "Slash",
    Esc: "Escape",
  };
  return names[key] ?? key;
}

const isNonAsciiCharacter = (key: string): boolean =>
  key.length === 1 && /[^\x00-\x7f]/.test(key);

/**
 * Matches a lowercase shortcut letter. Non-Latin layouts type another script
 * on that key, so they match by position. Remapped Latin layouts (e.g. Dvorak)
 * match only the letter they type.
 */
export function isShortcutLetter(
  event: Pick<KeyboardEvent, "key" | "code">,
  letter: string,
): boolean {
  return (
    event.key.toLowerCase() === letter ||
    (isNonAsciiCharacter(event.key) &&
      event.code === `Key${letter.toUpperCase()}`)
  );
}

export function matchesShortcut(
  event: KeyboardEvent,
  id: ShortcutId,
  isMac = isMacPlatform(),
): boolean {
  const binding: Binding = SHORTCUTS[id];
  if (
    event.defaultPrevented ||
    event.isComposing ||
    event.keyCode === 229 ||
    event.repeat ||
    event.altKey ||
    (event.ctrlKey && event.metaKey) ||
    (binding.mod
      ? isMac
        ? !event.metaKey || event.ctrlKey
        : !event.ctrlKey || event.metaKey
      : event.metaKey || event.ctrlKey) ||
    typeof event.key !== "string"
  )
    return false;

  // Some layouts need Shift to type a literal slash.
  if (id === "shortcuts" && event.key === "/") return true;
  if (event.shiftKey !== Boolean(binding.shift)) return false;
  const key = event.key;
  if (key.toLowerCase() === binding.key.toLowerCase()) return true;
  if (id === "shortcuts")
    return isNonAsciiCharacter(key) && event.code === "Slash";
  return /^[a-z]$/.test(binding.key) && isShortcutLetter(event, binding.key);
}

export function isShortcutTargetBlocked(event: KeyboardEvent): boolean {
  const target = event.target;
  // These surfaces own their keystrokes, including copy, terminal interrupts,
  // and editor shortcuts. Iframes naturally keep their events in their document.
  return (
    target instanceof Element &&
    Boolean(
      target.closest(
        '.xterm, .monaco-editor, [data-keyboard-shortcuts="ignore"]',
      ),
    )
  );
}

export function hasOpenShortcutOverlay(): boolean {
  return Boolean(
    document.querySelector(
      '[role="dialog"]:not([data-shortcuts-scope="navigation"]), [role="alertdialog"], [role="menu"][data-state="open"], [role="listbox"][data-state="open"]',
    ),
  );
}

export const OPEN_SHORTCUTS_EVENT = "open-keyboard-shortcuts";

export function openKeyboardShortcuts(): void {
  window.dispatchEvent(new Event(OPEN_SHORTCUTS_EVENT));
}
