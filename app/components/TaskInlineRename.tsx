"use client";

import { useEffect, useRef, useState } from "react";

/**
 * Title field shown in place of a sidebar task title. Enter saves, Escape or
 * leaving the field cancels, so a stray click never renames a task.
 */
export function TaskInlineRename({
  title,
  onSave,
  onCancel,
}: {
  title: string;
  /** Resolves once the save settles; the caller reports failures. */
  onSave: (title: string) => Promise<void>;
  /** `escape` keeps focus with the caller; `blur` means focus already moved on. */
  onCancel: (reason: "escape" | "blur") => void;
}) {
  const [value, setValue] = useState(title);
  const [saving, setSaving] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const settledRef = useRef(false);

  useEffect(() => {
    const input = inputRef.current;
    input?.focus();
    input?.select();
  }, []);

  const save = async () => {
    if (settledRef.current) return;
    settledRef.current = true;
    setSaving(true);
    await onSave(value);
  };
  const cancel = (reason: "escape" | "blur") => {
    if (settledRef.current) return;
    settledRef.current = true;
    onCancel(reason);
  };

  return (
    <input
      ref={inputRef}
      aria-label="Task name"
      autoComplete="off"
      maxLength={100}
      dir="auto"
      value={value}
      disabled={saving}
      onChange={(event) => setValue(event.target.value)}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === "Enter") {
          // Enter that confirms an IME candidate must not submit the rename.
          if (
            event.nativeEvent.isComposing ||
            event.nativeEvent.keyCode === 229
          )
            return;
          event.preventDefault();
          void save();
        } else if (event.key === "Escape") {
          event.preventDefault();
          cancel("escape");
        }
      }}
      onBlur={() => cancel("blur")}
      // Clicks and presses in the field must not open the task or start a drag.
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
      onMouseDown={(event) => event.stopPropagation()}
      onPointerDown={(event) => event.stopPropagation()}
      onTouchStart={(event) => event.stopPropagation()}
      onContextMenu={(event) => event.stopPropagation()}
      className="h-7 w-full min-w-0 rounded-md border border-ring bg-background px-1.5 text-sm font-medium text-foreground outline-none focus-visible:ring-1 focus-visible:ring-ring"
    />
  );
}
