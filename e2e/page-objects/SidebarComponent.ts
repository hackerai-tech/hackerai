import { Page, Locator, expect } from "@playwright/test";
import { TIMEOUTS } from "../constants";

export class SidebarComponent {
  private readonly subscriptionBadge: Locator;
  private readonly sidebarToggle: Locator;
  private readonly openSidebarButton: Locator;
  private readonly closeSidebarButton: Locator;

  constructor(private page: Page) {
    this.subscriptionBadge = page.getByTestId("subscription-badge");
    this.sidebarToggle = page.getByTestId("sidebar-toggle");
    this.openSidebarButton = page.getByRole("button", {
      name: "Open sidebar",
      exact: true,
    });
    this.closeSidebarButton = page.getByRole("button", {
      name: "Close sidebar",
      exact: true,
    });
  }

  async expandIfCollapsed(): Promise<void> {
    const badgeVisible = await this.subscriptionBadge
      .isVisible()
      .catch(() => false);

    if (!badgeVisible) {
      let opened = false;
      for (
        let index = 0;
        index < (await this.openSidebarButton.count());
        index += 1
      ) {
        const candidate = this.openSidebarButton.nth(index);
        if (await candidate.isVisible().catch(() => false)) {
          await candidate.click();
          opened = true;
          break;
        }
      }
      if (!opened) await this.sidebarToggle.click();
      await expect(this.subscriptionBadge).toBeVisible();
    }
  }

  /**
   * Collapse the sidebar by clicking the toggle (when expanded).
   * Use for tests that need to close then reopen the sidebar.
   */
  async collapse(): Promise<void> {
    const closeButton = this.closeSidebarButton.first();
    if (await closeButton.isVisible().catch(() => false)) {
      await closeButton.click();
      return;
    }
    await expect(this.sidebarToggle).toBeVisible({ timeout: TIMEOUTS.MEDIUM });
    await this.sidebarToggle.click();
  }

  async getSubscriptionTier(): Promise<string> {
    await this.expandIfCollapsed();
    return (await this.subscriptionBadge.textContent()) || "";
  }

  async verifySubscriptionTier(expectedTier: string): Promise<void> {
    await this.expandIfCollapsed();
    await expect(this.subscriptionBadge).toHaveText(expectedTier);
  }

  /**
   * Find a chat item in the sidebar by its title
   */
  async findChatByTitle(title: string): Promise<Locator> {
    return this.page.getByRole("button", { name: `Open task: ${title}` });
  }

  /**
   * Verify that a chat with the given title appears in the sidebar
   */
  async expectChatWithTitle(
    title: string,
    timeout: number = TIMEOUTS.MEDIUM,
  ): Promise<void> {
    const chatItem = await this.findChatByTitle(title);
    await expect(chatItem).toBeVisible({ timeout });
  }

  /**
   * Navigate to a chat by clicking its sidebar item.
   * Uses .first() when multiple elements match (e.g. same chat in pinned + list).
   * Scrolls the item into view so the visible instance is clicked.
   */
  async clickChatByTitle(title: string): Promise<void> {
    const chatItem = (await this.findChatByTitle(title)).first();
    await chatItem.scrollIntoViewIfNeeded();
    await chatItem.click();
  }

  /**
   * Navigate to a chat by clicking the sidebar item with the given chat ID.
   * Use when multiple chats share the same title and you need the exact chat (e.g. from URL).
   */
  async clickChatById(chatId: string): Promise<void> {
    const chatItem = this.page.getByTestId(`chat-item-${chatId}`).first();
    await chatItem.scrollIntoViewIfNeeded();
    await chatItem.click();
  }

  /**
   * Find the sidebar menu item that navigates to the given chat URL and click it.
   * Uses the URL to resolve the chat ID and clicks the item with matching test ID.
   */
  async clickChatByUrl(url: string): Promise<void> {
    const chatId = new URL(url).pathname.replace(/^\/c\//, "");
    await this.clickChatById(chatId);
  }

  /**
   * Verify that a chat with the given ID appears in the sidebar.
   */
  async expectChatWithId(
    chatId: string,
    timeout: number = TIMEOUTS.MEDIUM,
  ): Promise<void> {
    const chatItem = this.page.getByTestId(`chat-item-${chatId}`).first();
    await expect(chatItem).toBeVisible({ timeout });
  }

  /**
   * Get the title of a sidebar task, without its accessible status suffix.
   */
  async getChatTitleById(chatId: string): Promise<string> {
    const chatItem = this.page.getByTestId(`chat-item-${chatId}`).first();
    return (await chatItem.getAttribute("title")) ?? "";
  }

  /**
   * Get all chat items in the sidebar
   */
  async getAllChatItems(): Promise<Locator> {
    return this.page.locator('[role="button"][aria-label^="Open task: "]');
  }

  /**
   * Get the count of chats in the sidebar
   */
  async getChatCount(): Promise<number> {
    const chatItems = await this.getAllChatItems();
    return await chatItems.count();
  }

  /**
   * Wait for the sidebar task list to become visible after expand.
   * The list stays mounted while collapsed and fades in after the width animation.
   */
  async waitForChatListReady(timeout: number = TIMEOUTS.MEDIUM): Promise<void> {
    const chatItems = await this.getAllChatItems();
    await Promise.race([
      chatItems.first().waitFor({ state: "visible", timeout }),
      this.page
        .getByTestId("sidebar-chat-empty")
        .waitFor({ state: "visible", timeout }),
    ]);
  }

  /**
   * Open the chat options dropdown menu for a chat by title.
   * Waits for the menu to be visible.
   */
  async openChatOptionsByTitle(title: string): Promise<void> {
    await this.openChatOptions(await this.findChatByTitle(title));
  }

  /**
   * Open the chat options dropdown menu for a chat by ID.
   * Use when the title may change; finds the sidebar item by test ID.
   */
  async openChatOptionsById(chatId: string): Promise<void> {
    const chatRow = this.page.getByTestId(`chat-item-${chatId}`).first();
    await this.openChatOptions(chatRow);
  }

  /**
   * Open the chat options dropdown menu for the chat at the given index (0-based position in the list).
   * Use this when titles are ambiguous or duplicated.
   */
  async openChatOptionsByIndex(index: number): Promise<void> {
    const chatItems = await this.getAllChatItems();
    await this.openChatOptions(chatItems.nth(index));
  }

  private async openChatOptions(chatRow: Locator): Promise<void> {
    await chatRow.hover();
    await chatRow.getByRole("button", { name: "Open task options" }).click();
    await expect(this.page.getByRole("menu")).toBeVisible({
      timeout: TIMEOUTS.SHORT,
    });
  }

  /**
   * Pin a chat by title: open its options menu and click Pin.
   */
  async clickPin(title: string): Promise<void> {
    await this.openChatOptionsByTitle(title);
    await this.page.getByRole("menuitem", { name: "Pin" }).click();
  }

  /**
   * Unpin a chat by title: open its options menu and click Unpin.
   */
  async clickUnpin(title: string): Promise<void> {
    await this.openChatOptionsByTitle(title);
    await this.page.getByRole("menuitem", { name: "Unpin" }).click();
  }

  /**
   * Pin a chat by index (0-based position in the list). Use when titles are ambiguous.
   */
  async clickPinByIndex(index: number): Promise<void> {
    await this.openChatOptionsByIndex(index);
    await this.page.getByRole("menuitem", { name: "Pin" }).click();
  }

  /**
   * Unpin a chat by index (0-based position in the list). Use when titles are ambiguous.
   */
  async clickUnpinByIndex(index: number): Promise<void> {
    await this.openChatOptionsByIndex(index);
    await this.page.getByRole("menuitem", { name: "Unpin" }).click();
  }

  /**
   * Wait for the pin icon to appear next to a chat's title in the list (after pinning).
   */
  async expectPinIconVisible(
    title: string,
    timeout: number = TIMEOUTS.MEDIUM,
  ): Promise<void> {
    const chatRow = await this.findChatByTitle(title);
    await expect(chatRow.getByTestId("chat-item-pin-icon")).toBeVisible({
      timeout,
    });
  }

  /**
   * Open the chat options dropdown menu for a chat by URL.
   * Extracts the chat ID from the URL and uses openChatOptionsById.
   */
  async openChatOptionsByUrl(url: string): Promise<void> {
    const chatId = new URL(url).pathname.replace(/^\/c\//, "");
    await this.openChatOptionsById(chatId);
  }

  /**
   * Pin a chat by URL: open its options menu and click Pin.
   */
  async clickPinByUrl(url: string): Promise<void> {
    await this.openChatOptionsByUrl(url);
    await this.page.getByRole("menuitem", { name: "Pin" }).click();
  }

  /**
   * Unpin a chat by URL: open its options menu and click Unpin.
   */
  async clickUnpinByUrl(url: string): Promise<void> {
    await this.openChatOptionsByUrl(url);
    await this.page.getByRole("menuitem", { name: "Unpin" }).click();
  }
}
