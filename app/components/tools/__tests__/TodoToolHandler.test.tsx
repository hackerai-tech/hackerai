import "@testing-library/jest-dom";
import React from "react";
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "@jest/globals";

import { TodoToolHandler } from "../TodoToolHandler";

const message = { id: "message-1", role: "assistant", parts: [] } as any;
const oneTodo = [{ id: "todo-1", content: "Scan ports", status: "pending" }];

describe("TodoToolHandler", () => {
  it("uses the singular label while streaming a one-item to-do update", () => {
    render(
      <TodoToolHandler
        message={message}
        status="streaming"
        part={{
          toolCallId: "todo-call-1",
          state: "input-available",
          input: { merge: true, todos: oneTodo },
        }}
      />,
    );

    expect(screen.getByText("Updating to-do list")).toBeVisible();
    expect(screen.getByText("1 item")).toBeVisible();
  });

  it("uses the singular label when a one-item to-do update fails", () => {
    render(
      <TodoToolHandler
        message={message}
        status="ready"
        part={{
          toolCallId: "todo-call-2",
          state: "output-error",
          input: { merge: true, todos: oneTodo },
          errorText: "Something went wrong",
        }}
      />,
    );

    expect(screen.getByText("Todo update failed")).toBeVisible();
    expect(screen.getByText("1 item")).toBeVisible();
  });
});
