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

const hidden = {
  shouldRenderActions: true,
  actionsAreVisible: false,
  shouldRenderTimestamp: true,
  timestampIsVisible: false,
};
const allVisible = {
  shouldRenderActions: true,
  actionsAreVisible: true,
  shouldRenderTimestamp: true,
  timestampIsVisible: true,
};
const suppressed = {
  shouldRenderActions: false,
  actionsAreVisible: false,
  shouldRenderTimestamp: false,
  timestampIsVisible: false,
};

describe("getMessageActionVisibility", () => {
  it("always shows the last assistant actions and time", () => {
    expect(getMessageActionVisibility(baseVisibilityInput)).toEqual(allVisible);
  });

  it("keeps a historical assistant time visible while its actions wait for desktop hover", () => {
    const historical = {
      ...baseVisibilityInput,
      isLastAssistantMessage: false,
    };
    expect(getMessageActionVisibility(historical)).toEqual({
      ...hidden,
      timestampIsVisible: true,
    });
    expect(
      getMessageActionVisibility({ ...historical, isHovered: true }),
    ).toEqual(allVisible);
  });

  it("reserves desktop user actions and time until hover", () => {
    const user = {
      ...baseVisibilityInput,
      isUser: true,
      isLastAssistantMessage: false,
    };
    expect(getMessageActionVisibility(user)).toEqual(hidden);
    expect(getMessageActionVisibility({ ...user, isHovered: true })).toEqual(
      allVisible,
    );
  });

  it.each([
    ["user", true, false],
    ["historical assistant", false, false],
    ["last assistant", false, true],
  ])(
    "shows %s actions and time permanently on mobile",
    (_role, isUser, isLastAssistantMessage) => {
      expect(
        getMessageActionVisibility({
          ...baseVisibilityInput,
          isUser,
          isLastAssistantMessage,
          isMobile: true,
        }),
      ).toEqual(allVisible);
    },
  );

  it("omits only the time when the timestamp is invalid", () => {
    expect(
      getMessageActionVisibility({
        ...baseVisibilityInput,
        isUser: true,
        isLastAssistantMessage: false,
        isMobile: true,
        hasTimestamp: false,
      }),
    ).toEqual({
      shouldRenderActions: true,
      actionsAreVisible: true,
      shouldRenderTimestamp: false,
      timestampIsVisible: false,
    });
  });

  it("suppresses actions and time while editing or while the last assistant is loading", () => {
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

type MessageActionsProps = ComponentProps<typeof MessageActions>;

const renderActions = (props: Partial<MessageActionsProps>) =>
  render(
    createElement(MessageActions, {
      messageText: "Answer",
      isUser: false,
      isLastAssistantMessage: false,
      canRegenerate: false,
      onRegenerate: jest.fn(),
      onEdit: jest.fn(),
      canEdit: false,
      isHovered: false,
      isEditing: false,
      status: "ready",
      messageCreatedAt: Date.now(),
      ...props,
    }),
  );

// jsdom computes no layout, so opacity classes are the observable visibility.
const isTransparent = (element: Element) =>
  element.closest(".opacity-0") !== null;

describe("MessageActions timestamp rendering", () => {
  it("shows a historical assistant time while its hidden actions stay focusable", () => {
    const createdAt = new Date(2021, 4, 1, 14, 34).getTime();
    const { container } = renderActions({ messageCreatedAt: createdAt });

    const time = container.querySelector("time");
    expect(time?.textContent).toContain("2:34 PM");
    expect(time?.getAttribute("datetime")).toBe(
      new Date(createdAt).toISOString(),
    );
    expect(isTransparent(time!)).toBe(false);

    const copy = screen.getByRole("button", { name: "Copy message" });
    expect(isTransparent(copy)).toBe(true);
    copy.focus();
    expect(copy).toHaveFocus();
  });

  it("reserves a desktop user time without showing it before hover", () => {
    const { container } = renderActions({
      isUser: true,
      messageText: "Question",
    });
    const time = container.querySelector("time");
    expect(time).not.toBeNull();
    expect(isTransparent(time!)).toBe(true);
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, 8.64e15 + 1])(
    "omits the time but keeps actions for invalid timestamp %s",
    (messageCreatedAt) => {
      const { container } = renderActions({
        isLastAssistantMessage: true,
        messageCreatedAt,
      });
      expect(container.querySelector("time")).toBeNull();
      expect(
        screen.getByRole("button", { name: "Copy message" }),
      ).toBeInTheDocument();
    },
  );

  it("renders no time while the last assistant is streaming", () => {
    const { container } = renderActions({
      isLastAssistantMessage: true,
      status: "streaming",
    });
    expect(container.querySelector("time")).toBeNull();
  });
});
