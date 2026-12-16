import { describe, expect, it, jest } from "@jest/globals";
import { render, screen } from "@testing-library/react";
import { createElement, type ComponentProps, type ReactNode } from "react";

jest.mock("@/components/ui/with-tooltip", () => ({
  WithTooltip: ({ trigger }: { trigger: ReactNode }) => trigger,
}));

const { MessageActions, getMessageActionVisibility } =
  require("../MessageActions") as typeof import("../MessageActions");

const baseVisibilityInput = {
  isUser: false,
  isLastAssistantMessage: true,
  isMobile: false,
  isHovered: false,
  isEditing: false,
  isLastAssistantLoading: false,
  hasTimestamp: true,
};

describe("getMessageActionVisibility", () => {
  it("keeps the last assistant actions visible and reserves timestamp space", () => {
    expect(getMessageActionVisibility(baseVisibilityInput)).toEqual({
      shouldRenderActions: true,
      actionsAreVisible: true,
      shouldReserveTimestamp: true,
      timestampIsVisible: false,
    });
  });

  it.each([
    ["historical assistant", false],
    ["user", true],
  ])("shows %s actions and time only on desktop hover", (_role, isUser) => {
    const input = {
      ...baseVisibilityInput,
      isUser,
      isLastAssistantMessage: false,
    };
    expect(getMessageActionVisibility(input)).toEqual({
      shouldRenderActions: true,
      actionsAreVisible: false,
      shouldReserveTimestamp: true,
      timestampIsVisible: false,
    });
    expect(getMessageActionVisibility({ ...input, isHovered: true })).toEqual({
      shouldRenderActions: true,
      actionsAreVisible: true,
      shouldReserveTimestamp: true,
      timestampIsVisible: true,
    });
  });

  it.each([
    ["user", true, false],
    ["historical assistant", false, false],
    ["last assistant", false, true],
  ])(
    "keeps %s actions and time visible on mobile",
    (_role, isUser, isLastAssistantMessage) => {
      expect(
        getMessageActionVisibility({
          ...baseVisibilityInput,
          isUser,
          isLastAssistantMessage,
          isMobile: true,
        }),
      ).toEqual({
        shouldRenderActions: true,
        actionsAreVisible: true,
        shouldReserveTimestamp: true,
        timestampIsVisible: true,
      });
    },
  );

  it("suppresses actions while editing or while the last assistant is loading", () => {
    const suppressed = {
      shouldRenderActions: false,
      actionsAreVisible: false,
      shouldReserveTimestamp: false,
      timestampIsVisible: false,
    };
    expect(
      getMessageActionVisibility({
        ...baseVisibilityInput,
        isMobile: true,
        isEditing: true,
      }),
    ).toEqual(suppressed);
    expect(
      getMessageActionVisibility({
        ...baseVisibilityInput,
        isMobile: true,
        isLastAssistantLoading: true,
      }),
    ).toEqual(suppressed);
  });
});

const renderActions = (props: Partial<ComponentProps<typeof MessageActions>>) =>
  render(
    createElement(MessageActions, {
      messageText: "Message",
      isUser: false,
      isLastAssistantMessage: true,
      canRegenerate: false,
      onRegenerate: jest.fn(),
      onEdit: jest.fn(),
      canEdit: false,
      isHovered: true,
      isEditing: false,
      status: "ready",
      messageCreatedAt: Date.now(),
      ...props,
    }),
  );

const precedes = (first: Node, second: Node) =>
  Boolean(
    first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING,
  );

describe("MessageActions timestamp placement", () => {
  it("places the user time before its actions and the assistant time after them", () => {
    const user = renderActions({ isUser: true });
    expect(
      precedes(
        user.container.querySelector("time")!,
        screen.getByRole("button", { name: "Copy message" }),
      ),
    ).toBe(true);
    user.unmount();

    const assistant = renderActions({ isUser: false });
    expect(
      precedes(
        screen.getByRole("button", { name: "Copy message" }),
        assistant.container.querySelector("time")!,
      ),
    ).toBe(true);
  });

  it("omits an invalid time but keeps the actions", () => {
    const { container } = renderActions({ messageCreatedAt: Number.NaN });
    expect(container.querySelector("time")).toBeNull();
    expect(
      screen.getByRole("button", { name: "Copy message" }),
    ).toBeInTheDocument();
  });
});
