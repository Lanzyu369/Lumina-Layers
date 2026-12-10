import { cleanup, render, screen } from "@testing-library/react";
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

describe("Lumina Box capture steps (English)", () => {
  it("renders English step labels with text status at step three", () => {
    render(<LuminaBoxCaptureSteps currentStep={3} />);
    expect(screen.getByTestId("lumina-box-capture-steps")).toHaveTextContent(
      translations.lumina_box_capture_current_step.en.replace("{step}", "3").replace("{name}", translations.lumina_box_capture_step_calculate.en));
    expect(screen.getByTestId("lumina-box-capture-step-1")).toHaveTextContent(translations.lumina_box_capture_step_completed.en);
    expect(screen.getByTestId("lumina-box-capture-step-3")).toHaveAttribute("aria-current", "step");
    expect(screen.getByTestId("lumina-box-capture-step-3")).toHaveTextContent(translations.lumina_box_capture_step_calculate.en);
    expect(screen.getByTestId("lumina-box-capture-step-3")).toHaveTextContent(`(${translations.lumina_box_capture_step_current.en})`);
    expect(screen.getByTestId("lumina-box-capture-step-4")).toHaveTextContent(translations.lumina_box_capture_step_upcoming.en);
    expect(screen.queryByText(/[一-鿿]/)).not.toBeInTheDocument();
  });
});
