import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import LuminaBoxWorkspace from "../components/LuminaBoxWorkspace";
import { translations } from "../i18n/translations";
import { useLuminaBoxBackedGradientSerialStore } from "../stores/luminaBoxBackedGradientSerialStore";
import { useLuminaBoxMaterialNavigation } from "../stores/luminaBoxMaterialNavigation";
import { useLuminaBoxStackSerialStore } from "../stores/luminaBoxStackSerialStore";

vi.mock("../components/LuminaBoxMaterialPanel", async () => {
  const { useState } = await import("react");
  const MockMaterialPanel = ({ task }: { task?: string }) => {
    const [count, setCount] = useState(0);
    return <div data-testid="material-capture-panel" data-task={task}>
      <button type="button" onClick={() => setCount((value) => value + 1)}>mark {count}</button>
    </div>;
  };
  return { default: MockMaterialPanel };
});
vi.mock("../components/LuminaBoxStackSamplesPanel", () => ({ default: () => <div data-testid="experimental-stack-panel" /> }));

const homeCard = (testId: string) => screen.getByTestId(testId);
const backHome = () => screen.getByTestId("lumina-box-back-home");

function pendingDisconnect() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

beforeEach(() => {
  localStorage.clear();
  useLuminaBoxMaterialNavigation.setState({ captureRequest: null, creationKind: "material", lastCaptureArchive: null });
  useLuminaBoxBackedGradientSerialStore.setState({
    status: "disconnected", disconnect: vi.fn(async () => undefined),
  });
  useLuminaBoxStackSerialStore.setState({
    status: "disconnected", disconnect: vi.fn(async () => undefined),
  });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe("Lumina Box task selection workspace", () => {
  it("opens on the function selection page with three task cards and no layered tabs", () => {
    localStorage.setItem("lumina-box-workspace-tab-v1", "stack-samples");
    render(<LuminaBoxWorkspace />);
    expect(screen.getByTestId("lumina-box-home")).toBeInTheDocument();
    // No duplicate large "Lumina Box" heading on the home page; the region
    // keeps an accessible (non-visual) name instead.
    expect(screen.queryByRole("heading", { name: "Lumina Box" })).not.toBeInTheDocument();
    expect(screen.getByRole("region", { name: translations.lumina_box_workspace_tabs.zh }))
      .toBe(screen.getByTestId("lumina-box-home"));
    const materialCard = homeCard("lumina-box-home-material");
    const backingCard = homeCard("lumina-box-home-backing");
    const stackCard = homeCard("lumina-box-home-stack");
    expect(materialCard).toHaveTextContent(translations.lumina_box_home_new_material_title.zh);
    expect(materialCard).toHaveTextContent(translations.lumina_box_home_new_material_desc.zh);
    expect(backingCard).toHaveTextContent(translations.lumina_box_home_backing_title.zh);
    expect(backingCard).toHaveTextContent(translations.lumina_box_home_backing_desc.zh);
    expect(stackCard).toHaveTextContent(translations.lumina_box_workspace_stack_samples.zh);
    expect(stackCard).toHaveTextContent(translations.lumina_box_home_stack_desc.zh);
    // Three equal cards: the card itself is the entry, with no nested fake button.
    for (const card of [materialCard, backingCard, stackCard]) {
      expect(card.tagName).toBe("BUTTON");
      expect(card.querySelector("button")).toBeNull();
      expect(card).not.toBeDisabled();
    }
    expect(materialCard.className).toBe(backingCard.className);
    expect(backingCard.className).toBe(stackCard.className);
    expect(materialCard.className).not.toContain("border-blue-600");
    // Decorative entry icons stay out of the accessible name (which still
    // comes from the card text) and share one size/stroke across all cards.
    for (const [card, kind] of [[materialCard, "material"], [backingCard, "backing"], [stackCard, "stack"]] as const) {
      const icon = card.querySelector<SVGSVGElement>(`svg[data-icon-kind="${kind}"]`);
      expect(icon, kind).not.toBeNull();
      expect(icon).toHaveAttribute("aria-hidden", "true");
      expect(icon?.getAttribute("width")).toBe("34");
      expect(icon?.getAttribute("height")).toBe("34");
      expect(icon?.getAttribute("stroke-width")).toBe("2");
    }
    // Material entry reads as a filament spool: flange ellipse with a
    // centre hole, not a plain target/crosshair pair of circles.
    const materialIcon = materialCard.querySelector('svg[data-icon-kind="material"]');
    expect(materialIcon?.querySelectorAll("ellipse")).toHaveLength(2);
    expect(materialIcon?.querySelectorAll("circle")).toHaveLength(0);
    // Backing entry shows one white and one black plate at a glance.
    const backingFills = [...backingCard.querySelectorAll('svg[data-icon-kind="backing"] rect')]
      .map((rect) => rect.getAttribute("fill"));
    expect(backingFills).toContain("#ffffff");
    expect(backingFills).toContain("#111827");
    const homeText = screen.getByTestId("lumina-box-home").textContent ?? "";
    for (const removed of ["主要入口", "办理", "开始采集新耗材", "进入背板采集", "进入叠色样片", "先选择要办的一项功能", "按下面的步骤"]) {
      expect(homeText, removed).not.toContain(removed);
    }
    expect(screen.queryByRole("tablist")).not.toBeInTheDocument();
    expect(screen.queryByTestId("material-capture-panel")).not.toBeInTheDocument();
    expect(screen.queryByTestId("experimental-stack-panel")).not.toBeInTheDocument();
    expect(screen.queryByText("返回 Lumina Box")).not.toBeInTheDocument();
  });

  it("centers the three-card group in the remaining content area", () => {
    render(<LuminaBoxWorkspace />);
    // The home section is the scroll container below the nav rails; making it
    // a flex container lets the card group center inside the visible area.
    const home = screen.getByTestId("lumina-box-home");
    const homeClasses = home.className.split(/\s+/);
    expect(homeClasses).toContain("flex");
    expect(homeClasses).toContain("flex-1");
    expect(homeClasses).toContain("overflow-auto");
    // margin:auto is the safe-centering mechanism: it centers when the group
    // fits and collapses to 0 (scroll from the top) when it does not.
    const centeredGroup = homeCard("lumina-box-home-material").parentElement?.parentElement;
    expect(centeredGroup).not.toBeNull();
    const groupClasses = centeredGroup?.className.split(/\s+/) ?? [];
    expect(groupClasses).toContain("m-auto");
    expect(groupClasses).toContain("w-full");
    expect(groupClasses).toContain("max-w-6xl");
  });

  it("activates whole cards from the keyboard with Enter and Space", async () => {
    const user = userEvent.setup();
    render(<LuminaBoxWorkspace />);
    const materialCard = homeCard("lumina-box-home-material");
    materialCard.focus();
    expect(document.activeElement).toBe(materialCard);
    await user.keyboard("{Enter}");
    const panel = await screen.findByTestId("material-capture-panel");
    expect(panel).toHaveAttribute("data-task", "material");

    fireEvent.click(backHome());
    await waitFor(() => expect(screen.getByTestId("lumina-box-home")).toBeInTheDocument());
    const backingCard = homeCard("lumina-box-home-backing");
    backingCard.focus();
    expect(document.activeElement).toBe(backingCard);
    await user.keyboard(" ");
    await waitFor(() => expect(screen.getByTestId("material-capture-panel")).toHaveAttribute("data-task", "backing"));
  });

  it("opens material capture from its card and returns without losing in-progress panel state", async () => {
    render(<LuminaBoxWorkspace />);
    fireEvent.click(homeCard("lumina-box-home-material"));
    const panel = await screen.findByTestId("material-capture-panel");
    expect(panel).toHaveAttribute("data-task", "material");
    expect(screen.queryByTestId("lumina-box-home")).not.toBeInTheDocument();
    expect(backHome()).toHaveTextContent(translations.lumina_box_back_to_home.zh);
    fireEvent.click(screen.getByRole("button", { name: "mark 0" }));

    fireEvent.click(backHome());
    await waitFor(() => expect(screen.getByTestId("lumina-box-home")).toBeInTheDocument());
    expect(document.activeElement).toBe(screen.getByTestId("lumina-box-home"));
    expect(useLuminaBoxBackedGradientSerialStore.getState().disconnect).toHaveBeenCalled();
    // The panel stays mounted (hidden), so its local state survives the return.
    expect(screen.getByTestId("material-capture-panel")).toBeInTheDocument();

    fireEvent.click(homeCard("lumina-box-home-material"));
    await waitFor(() => expect(screen.getByTestId("material-capture-panel")).toBeVisible());
    expect(screen.getByRole("button", { name: "mark 1" })).toBeInTheDocument();
  });

  it("opens backing capture as its own task on the shared material panel", async () => {
    render(<LuminaBoxWorkspace />);
    fireEvent.click(homeCard("lumina-box-home-backing"));
    const panel = await screen.findByTestId("material-capture-panel");
    expect(panel).toHaveAttribute("data-task", "backing");
    expect(backHome()).toHaveTextContent(translations.lumina_box_back_to_home.zh);
  });

  it("keeps the shared back-to-home button ringless in every state while preserving keyboard activation", async () => {
    const user = userEvent.setup();
    render(<LuminaBoxWorkspace />);
    // The one back button is shared by all three task entries; check it on
    // each entry so no entry can reintroduce a clipped focus frame.
    const expectedNoRing = ["outline-none", "shadow-none", "focus:ring-0", "focus-visible:ring-0", "focus:shadow-none", "focus-visible:shadow-none"];
    for (const [testId, panelId] of [
      ["lumina-box-home-material", "material-capture-panel"],
      ["lumina-box-home-backing", "material-capture-panel"],
      ["lumina-box-home-stack", "experimental-stack-panel"],
    ] as const) {
      fireEvent.click(homeCard(testId));
      await screen.findByTestId(panelId);
      const back = backHome();
      const classes = back.className.split(/\s+/);
      for (const required of expectedNoRing) expect(classes, required).toContain(required);
      expect(back.className).not.toMatch(/focus:ring-[1-9]|focus:ring-\[|focus-visible:ring-[1-9]|focus-visible:ring-\[/);
      expect(back.className).not.toContain("focus:ring-[var(--focus-ring)]");
      // Interaction is hinted by text colour / underline instead of a frame.
      for (const required of ["hover:text-blue-800", "hover:underline", "focus-visible:text-blue-800", "focus-visible:underline", "active:text-blue-900"]) {
        expect(classes, required).toContain(required);
      }
      // Native button semantics stay: focus lands on it, Enter activates it.
      back.focus();
      expect(document.activeElement).toBe(back);
      await user.keyboard("{Enter}");
      await waitFor(() => expect(screen.getByTestId("lumina-box-home")).toBeInTheDocument());
    }
    // Space activation on the same shared control (checked once).
    fireEvent.click(homeCard("lumina-box-home-material"));
    await screen.findByTestId("material-capture-panel");
    backHome().focus();
    expect(document.activeElement).toBe(backHome());
    await user.keyboard(" ");
    await waitFor(() => expect(screen.getByTestId("lumina-box-home")).toBeInTheDocument());
  });

  it("opens stack samples and releases each task's own connection when leaving it", async () => {
    render(<LuminaBoxWorkspace />);
    fireEvent.click(homeCard("lumina-box-home-stack"));
    expect(await screen.findByTestId("experimental-stack-panel")).toBeInTheDocument();
    expect(useLuminaBoxBackedGradientSerialStore.getState().disconnect).not.toHaveBeenCalled();

    fireEvent.click(backHome());
    await waitFor(() => expect(screen.getByTestId("lumina-box-home")).toBeInTheDocument());
    expect(useLuminaBoxStackSerialStore.getState().disconnect).toHaveBeenCalledOnce();
  });

  it("keeps the current page mounted and disables return while disconnect is pending", async () => {
    const pending = pendingDisconnect();
    useLuminaBoxBackedGradientSerialStore.setState({
      status: "connected",
      disconnect: vi.fn(() => {
        useLuminaBoxBackedGradientSerialStore.setState({ status: "disconnecting" });
        return pending.promise;
      }),
    });
    render(<LuminaBoxWorkspace />);
    fireEvent.click(homeCard("lumina-box-home-material"));
    await screen.findByTestId("material-capture-panel");
    fireEvent.click(backHome());
    expect(screen.getByTestId("material-capture-panel")).toBeVisible();
    expect(backHome()).toBeDisabled();
    expect(screen.getByRole("status")).toHaveTextContent(translations.lumina_box_workspace_disconnecting.zh);

    await act(async () => {
      useLuminaBoxBackedGradientSerialStore.setState({ status: "disconnected" });
      pending.resolve();
    });
    expect(screen.getByTestId("lumina-box-home")).toBeInTheDocument();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("stays on the task page when disconnect finishes without releasing the port and allows a retry", async () => {
    const disconnect = vi.fn(async () => {
      useLuminaBoxBackedGradientSerialStore.setState({ status: "disconnecting" });
    });
    useLuminaBoxBackedGradientSerialStore.setState({ status: "connected", disconnect });
    render(<LuminaBoxWorkspace />);
    fireEvent.click(homeCard("lumina-box-home-material"));
    await screen.findByTestId("material-capture-panel");
    fireEvent.click(backHome());
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent(translations.lumina_box_workspace_switch_failed.zh));
    expect(screen.getByTestId("material-capture-panel")).toBeVisible();
    expect(screen.queryByTestId("lumina-box-home")).not.toBeInTheDocument();
    expect(backHome()).not.toBeDisabled();

    disconnect.mockImplementationOnce(async () => {
      useLuminaBoxBackedGradientSerialStore.setState({ status: "disconnected" });
    });
    fireEvent.click(backHome());
    await waitFor(() => expect(screen.getByTestId("lumina-box-home")).toBeInTheDocument());
    expect(disconnect).toHaveBeenCalledTimes(2);
  });

  it("shows a retryable failure when leaving stack capture disconnect rejects", async () => {
    render(<LuminaBoxWorkspace />);
    fireEvent.click(homeCard("lumina-box-home-stack"));
    await screen.findByTestId("experimental-stack-panel");
    useLuminaBoxStackSerialStore.setState({
      status: "connected",
      disconnect: vi.fn(async () => { throw new Error("port_close_failed"); }),
    });

    fireEvent.click(backHome());
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent(translations.lumina_box_workspace_switch_failed.zh));
    expect(screen.getByTestId("experimental-stack-panel")).toBeVisible();
    expect(backHome()).not.toBeDisabled();
  });

  it("goes straight to material capture when a library resume request is pending", async () => {
    useLuminaBoxMaterialNavigation.setState({ captureRequest: { datasetId: "dataset-1", materialSymbol: "R" } });
    render(<LuminaBoxWorkspace />);
    const panel = await screen.findByTestId("material-capture-panel");
    expect(panel).toHaveAttribute("data-task", "material");
    expect(screen.queryByTestId("lumina-box-home")).not.toBeInTheDocument();
  });

  it("starts on function selection again after remount", async () => {
    const view = render(<LuminaBoxWorkspace />);
    fireEvent.click(homeCard("lumina-box-home-stack"));
    await screen.findByTestId("experimental-stack-panel");
    view.unmount();

    render(<LuminaBoxWorkspace />);
    expect(screen.getByTestId("lumina-box-home")).toBeInTheDocument();
    expect(screen.queryByTestId("experimental-stack-panel")).not.toBeInTheDocument();
  });

  it("keeps every new capture label free of internal codenames in both languages", () => {
    const keys = [
      "lumina_box_back_to_home", "lumina_box_home_new_material_title",
      "lumina_box_home_new_material_desc",
      "lumina_box_home_backing_title", "lumina_box_home_backing_desc",
      "lumina_box_home_stack_desc",
      "lumina_box_capture_step_info", "lumina_box_capture_step_readings", "lumina_box_capture_step_calculate",
      "lumina_box_capture_step_save", "lumina_box_capture_step_current", "lumina_box_capture_step_completed",
      "lumina_box_capture_step_upcoming", "lumina_box_backing_new_profile",
    ];
    for (const key of keys) {
      const entry = translations[key];
      expect(entry, key).toBeDefined();
      expect(entry.zh.length, key).toBeGreaterThan(0);
      expect(entry.en.length, key).toBeGreaterThan(0);
      expect(entry.en, key).not.toBe(entry.zh);
      expect(entry.zh, key).not.toMatch(/v4|Stage A|stage_a|内部/i);
      expect(entry.en, key).not.toMatch(/v4|Stage A|stage_a/i);
      expect(entry.zh, key).not.toContain("返回 Lumina Box");
    }
    for (const removedKey of [
      "lumina_box_home_title",
      "lumina_box_home_subtitle", "lumina_box_home_new_material_chip", "lumina_box_home_new_material_cta",
      "lumina_box_home_backing_cta", "lumina_box_home_stack_cta", "lumina_box_task_material_subtitle",
      "lumina_box_capture_current_step",
    ]) {
      expect(translations[removedKey], removedKey).toBeUndefined();
    }
  });
});
