import "@testing-library/jest-dom";
import { describe, expect, it } from "@jest/globals";
import { render } from "@testing-library/react";
import { HackerAISVG } from "../hackerai-svg";

describe("HackerAISVG", () => {
  it("preserves viewBox, scaled dimensions, theme fills, and optional className", () => {
    const { container: darkContainer } = render(
      <HackerAISVG theme="dark" scale={0.12} className="custom-logo" />,
    );
    const darkSvg = darkContainer.querySelector("svg");
    expect(darkSvg).not.toBeNull();
    expect(darkSvg).toHaveAttribute("viewBox", "0 0 512 512");
    expect(darkSvg).toHaveAttribute("width", String(189 * 0.12));
    expect(darkSvg).toHaveAttribute("height", String(194 * 0.12));
    expect(darkSvg).toHaveClass("custom-logo");
    expect(darkSvg?.querySelector("path")).toHaveAttribute("fill", "#fff");

    const { container: lightContainer } = render(<HackerAISVG theme="light" />);
    const lightSvg = lightContainer.querySelector("svg");
    expect(lightSvg).toHaveAttribute("width", "189");
    expect(lightSvg).toHaveAttribute("height", "194");
    expect(lightSvg?.querySelector("path")).toHaveAttribute("fill", "#000");
  });

  it("stays compact in rendered HTML to prevent bloated bitmap-traced SVG regressions", () => {
    const { container } = render(<HackerAISVG theme="dark" scale={0.12} />);
    const markupBytes = Buffer.byteLength(container.innerHTML, "utf8");
    expect(markupBytes).toBeLessThan(4000);
  });
});
