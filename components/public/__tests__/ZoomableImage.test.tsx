import "@testing-library/jest-dom";
import { describe, expect, it, jest } from "@jest/globals";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ZoomableImage } from "../ZoomableImage";

jest.mock("@workos-inc/authkit-nextjs/components", () => ({
  useAuth: () => ({ loading: false, user: null }),
}));

jest.mock("@/app/hooks/useTauri", () => ({
  navigateToAuth: jest.fn(),
}));

describe("ZoomableImage", () => {
  it("renders a <picture> with AVIF and WebP sources, lazy loading by default, and preserves them in the zoom dialog", async () => {
    const user = userEvent.setup();
    const { container } = render(
      <ZoomableImage
        src="/images/hackerai-product-agent.png"
        avifSrc="/images/hackerai-product-agent.avif"
        webpSrc="/images/hackerai-product-agent.webp"
        alt="Agent screenshot"
        width={3840}
        height={2160}
      />,
    );

    const inlinePicture = container.querySelector("picture");
    expect(inlinePicture).not.toBeNull();
    const inlineSources = Array.from(
      inlinePicture!.querySelectorAll("source"),
    ).map((el) => ({
      type: el.getAttribute("type"),
      srcSet: el.getAttribute("srcset"),
    }));
    expect(inlineSources).toEqual([
      { type: "image/avif", srcSet: "/images/hackerai-product-agent.avif" },
      { type: "image/webp", srcSet: "/images/hackerai-product-agent.webp" },
    ]);

    const inlineImg = screen.getByRole("img", { name: "Agent screenshot" });
    expect(inlineImg).toHaveAttribute(
      "src",
      "/images/hackerai-product-agent.png",
    );
    expect(inlineImg).toHaveAttribute("width", "3840");
    expect(inlineImg).toHaveAttribute("height", "2160");
    expect(inlineImg).toHaveAttribute("loading", "lazy");

    await user.click(
      screen.getByRole("button", { name: "View larger: Agent screenshot" }),
    );

    const dialog = await screen.findByRole("dialog");
    const dialogPicture = dialog.querySelector("picture");
    expect(dialogPicture).not.toBeNull();
    const dialogSources = Array.from(
      dialogPicture!.querySelectorAll("source"),
    ).map((el) => ({
      type: el.getAttribute("type"),
      srcSet: el.getAttribute("srcset"),
    }));
    expect(dialogSources).toEqual(inlineSources);
    expect(
      within(dialog).getByRole("img", { name: "Agent screenshot" }),
    ).toHaveAttribute("src", "/images/hackerai-product-agent.png");
  });

  it("sets eager loading and high fetchPriority only when priority is true", () => {
    render(
      <ZoomableImage
        src="/images/example.png"
        alt="Priority screenshot"
        width={1200}
        height={800}
        priority
      />,
    );

    const img = screen.getByRole("img", { name: "Priority screenshot" });
    expect(img).toHaveAttribute("loading", "eager");
    expect(img).toHaveAttribute("fetchpriority", "high");
  });

  it("does not preload the hidden desktop hero on /product and provides AVIF/WebP sources for all screenshots", async () => {
    const ProductPage = (await import("@/app/product/page")).default;
    const { container } = render(<ProductPage />);

    const pictures = Array.from(container.querySelectorAll("picture"));
    expect(pictures).toHaveLength(4);

    for (const picture of pictures) {
      const avif = picture.querySelector('source[type="image/avif"]');
      const webp = picture.querySelector('source[type="image/webp"]');
      const img = picture.querySelector("img");
      expect(avif?.getAttribute("srcset")).toMatch(/^\/images\/.+\.avif$/);
      expect(webp?.getAttribute("srcset")).toMatch(/^\/images\/.+\.webp$/);
      expect(img).toHaveAttribute("loading", "lazy");
      expect(img).not.toHaveAttribute("fetchpriority", "high");
    }
  });
});
