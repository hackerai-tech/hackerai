"use client";

import { useState, type ComponentProps } from "react";
import { Input } from "@/components/ui/input";

type SeatCountInputProps = Omit<
  ComponentProps<typeof Input>,
  "type" | "value" | "defaultValue" | "onChange" | "onBlur" | "min" | "max"
> & {
  value: number;
  min: number;
  max: number;
  onValueChange: (seats: number) => void;
};

/**
 * Seat number box. It keeps an unfinished entry, such as the "1" of "12", on
 * screen instead of raising it to the minimum, which would turn "12" into "22".
 * Only counts inside the limits are reported; leaving the box settles the rest.
 */
export function SeatCountInput({
  value,
  min,
  max,
  onValueChange,
  ...props
}: SeatCountInputProps) {
  const [draft, setDraft] = useState<{ text: string; seats: number }>();
  // The +/- buttons can change the count while a draft is open.
  const text = draft?.seats === value ? draft.text : String(value);

  return (
    <Input
      {...props}
      type="number"
      min={min}
      max={max}
      value={text}
      onChange={(event) => {
        const typed = event.target.value;
        const count = parseInt(typed, 10);
        if (count > max) {
          setDraft(undefined);
          onValueChange(max);
        } else if (count >= min) {
          setDraft({ text: typed, seats: count });
          onValueChange(count);
        } else {
          setDraft({ text: typed, seats: value });
        }
      }}
      onBlur={() => {
        setDraft(undefined);
        if (parseInt(text, 10) < min) onValueChange(min);
      }}
    />
  );
}
