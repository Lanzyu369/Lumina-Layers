import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { translations } from "../i18n/translations";

vi.mock("../i18n/context", () => ({
  useI18n: () => ({
    t: (key: string) => translations[key]?.en ?? key,
    lang: "en" as const,
  }),
  I18nProvider: ({ children }: { children?: React.ReactNode }) => children,
}));

import LuminaBoxCaptureSteps from "../components/LuminaBoxCaptureSteps";

afterEach(() => { cleanup(); });

const visibleText = (el: HTMLElement) => {
  const clone = el.cloneNode(true) as HTMLElement;
  clone.querySelectorAll(".sr-only").forEach((node) => node.remove());
  return clone.textContent ?? "";
};

describe("Lumina Box capture steps (English)", () => {
  it("renders English step labels with visual-only status at step three", () => {
    render(<LuminaBoxCaptureSteps currentStep={3} />);
    const container = screen.getByTestId("lumina-box-capture-steps");
    const step1 = screen.getByTestId("lumina-box-capture-step-1");
    const step3 = screen.getByTestId("lumina-box-capture-step-3");
    const step4 = screen.getByTestId("lumina-box-capture-step-4");
    // No visible "current step N: name" line and no visible status suffixes.
    expect(visibleText(container)).not.toContain("Current step 3");
    expect(visibleText(step1)).toBe(`✓${translations.lumina_box_capture_step_info.en}`);
    expect(visibleText(step3)).toBe(`3${translations.lumina_box_capture_step_calculate.en}`);
    expect(visibleText(step4)).toBe(`4${translations.lumina_box_capture_step_save.en}`);
    expect(visibleText(container)).not.toContain(translations.lumina_box_capture_step_completed.en);
    expect(visibleText(container)).not.toContain(translations.lumina_box_capture_step_current.en);
    expect(visibleText(container)).not.toContain(translations.lumina_box_capture_step_upcoming.en);
    // Real state is still exposed to assistive tech.
    expect(step1).toHaveAttribute("data-state", "completed");
    expect(step1.querySelector(".sr-only")).toHaveTextContent(translations.lumina_box_capture_step_completed.en);
    expect(step3).toHaveAttribute("aria-current", "step");
    expect(step3).toHaveAttribute("data-state", "current");
    expect(step3.querySelector(".sr-only")).toHaveTextContent(translations.lumina_box_capture_step_current.en);
    expect(step4).toHaveAttribute("data-state", "upcoming");
    expect(step4.querySelector(".sr-only")).toHaveTextContent(translations.lumina_box_capture_step_upcoming.en);
    expect(screen.queryByText(/[一-鿿]/)).not.toBeInTheDocument();
  });

  it("makes only reached steps buttons and reports navigation to earlier steps", () => {
    const onNavigate = vi.fn();
    render(<LuminaBoxCaptureSteps currentStep={4} reachableStep={4} onNavigate={onNavigate} />);
    const step1 = screen.getByTestId("lumina-box-capture-step-1");
    const step3 = screen.getByTestId("lumina-box-capture-step-3");
    const step4 = screen.getByTestId("lumina-box-capture-step-4");
    // The current step stays plain text with aria-current; earlier reached
    // steps are real buttons.
    expect(within(step4).queryByRole("button")).not.toBeInTheDocument();
    expect(step4).toHaveAttribute("aria-current", "step");
    fireEvent.click(within(step1).getByRole("button", { name: /Enter details/ }));
    expect(onNavigate).toHaveBeenCalledWith(1);
    fireEvent.click(within(step3).getByRole("button", { name: /Calculate data/ }));
    expect(onNavigate).toHaveBeenCalledWith(3);
  });

  it("keeps unreached steps as plain text so prerequisites cannot be bypassed", () => {
    const onNavigate = vi.fn();
    render(<LuminaBoxCaptureSteps currentStep={2} reachableStep={2} onNavigate={onNavigate} />);
    expect(within(screen.getByTestId("lumina-box-capture-step-3")).queryByRole("button")).not.toBeInTheDocument();
    expect(within(screen.getByTestId("lumina-box-capture-step-4")).queryByRole("button")).not.toBeInTheDocument();
    expect(within(screen.getByTestId("lumina-box-capture-step-1")).getByRole("button")).toBeInTheDocument();
  });
});
