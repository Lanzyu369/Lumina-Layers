import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import LuminaBoxWorkspace from "../components/LuminaBoxWorkspace";
import * as captureApi from "../api/luminaBoxBackedGradient";
import * as materialApi from "../api/luminaBoxMaterials";
import { useLuminaBoxBackedGradientSerialStore } from "../stores/luminaBoxBackedGradientSerialStore";
import { useLuminaBoxStackSerialStore } from "../stores/luminaBoxStackSerialStore";
import { useLuminaBoxMaterialNavigation } from "../stores/luminaBoxMaterialNavigation";
import { DEFAULT_SETTINGS, useSettingsStore } from "../stores/settingsStore";
import { appendGradientCapture, completeGradientDataset, gradientRun } from "./fixtures/backedGradient";

vi.mock("../api/luminaBoxBackedGradient", async (original) => ({ ...(await original<typeof captureApi>()),
  listBackedGradientDatasets: vi.fn(), loadBackedGradientDataset: vi.fn(), saveBackedGradientCapture: vi.fn(),
  selectBackedGradientCapture: vi.fn(), importBackedGradientDataset: vi.fn(),
}));
vi.mock("../api/luminaBoxMaterials", async (original) => ({ ...(await original<typeof materialApi>()),
  listLuminaBoxBackingReferences: vi.fn(), createLuminaBoxMaterialDataset: vi.fn(), createLuminaBoxBackingDataset: vi.fn(),
  createLuminaBoxBlackWhitePair: vi.fn(), listLuminaBoxBackingMaterials: vi.fn(), createLuminaBoxBackingMaterialDataset: vi.fn(),
  listLuminaBoxMaterialFits: vi.fn(), startLuminaBoxMaterialFit: vi.fn(), loadLuminaBoxMaterialFit: vi.fn(),
  loadLuminaBoxMaterialFitResult: vi.fn(), saveLuminaBoxMaterialArchive: vi.fn(), generateLuminaBoxCompatArchive: vi.fn(),
}));

const reference = { reference_id: "reference-1", name: "PETG white / black", white_name: "KYNIX PETG White", black_name: "KYNIX PETG Black",
  source_dataset_id: "dataset-1", created_at: "2026-10-07T00:00:00Z" };
const whiteBacking: materialApi.LuminaBoxBackingMaterial = { material_id: "white-1", role: "W", name: "KYNIX PETG White", status: "ready" };
const blackBacking: materialApi.LuminaBoxBackingMaterial = { material_id: "black-1", role: "K", name: "KYNIX PETG Black", status: "ready" };

let dataset: materialApi.LuminaBoxMaterialDataset;
let other: materialApi.LuminaBoxMaterialDataset;
const singleMaterial = () => {
  const full = completeGradientDataset();
  const captures = full.captures.filter((record) => record.sample_role === "coated" && record.material_symbol === "R");
  const ids = new Set(captures.map((record) => record.record_id));
  return { ...full, name: "PETG Red", workflow: { kind: "material", material_symbol: "R", reference_id: reference.reference_id },
    captures, selected_capture_ids: Object.fromEntries(Object.entries(full.selected_capture_ids).filter(([, id]) => ids.has(id))) } as materialApi.LuminaBoxMaterialDataset;
};
const separateWhiteBacking = (): materialApi.LuminaBoxMaterialDataset => {
  const full = completeGradientDataset();
  const captures = full.captures.filter((record) => record.sample_role === "bare_backing" && record.backing === "W"
    || record.material_symbol === "W" && record.backing === "K");
  const ids = new Set(captures.map((record) => record.record_id));
  return { ...full, dataset_id: "white-capture", name: whiteBacking.name,
    workflow: { kind: "backing_material", material_symbol: "W", backing_material_id: whiteBacking.material_id,
      opposite_material_id: blackBacking.material_id, opposite_name: blackBacking.name }, captures,
    selected_capture_ids: Object.fromEntries(Object.entries(full.selected_capture_ids).filter(([, id]) => ids.has(id))) };
};
const originalSerial = Object.getOwnPropertyDescriptor(navigator, "serial");

beforeEach(() => {
  vi.resetAllMocks();
  localStorage.clear();
  dataset = singleMaterial();
  other = { ...singleMaterial(), dataset_id: "other-material", name: "Other Material" };
  useSettingsStore.setState({ ...DEFAULT_SETTINGS });
  useLuminaBoxMaterialNavigation.setState({ captureRequest: null, creationKind: "material", lastCaptureArchive: null, libraryProfileKind: "stage_a" });
  Object.defineProperty(navigator, "serial", { configurable: true, value: { requestPort: vi.fn() } });
  useLuminaBoxBackedGradientSerialStore.setState({ status: "disconnected", mode: "unknown", issue: null, captureId: "scope-0", pendingCount: 0,
    lastError: null, trace: [], connect: vi.fn(), disconnect: vi.fn(async () => undefined), replay: vi.fn(),
    resetCapture: vi.fn(() => useLuminaBoxBackedGradientSerialStore.setState({ captureId: "scope-1", pendingCount: 0 })) });
  useLuminaBoxStackSerialStore.setState({ status: "disconnected", disconnect: vi.fn(async () => undefined) });
  vi.mocked(captureApi.listBackedGradientDatasets).mockImplementation(async () => [dataset, other]);
  vi.mocked(captureApi.loadBackedGradientDataset).mockImplementation(async (id) => id === other.dataset_id ? other : dataset);
  vi.mocked(captureApi.saveBackedGradientCapture).mockImplementation(async (_id, request) => {
    const response = appendGradientCapture(dataset, request); dataset = { ...response.dataset, workflow: dataset.workflow }; return { ...response, dataset };
  });
  vi.mocked(materialApi.listLuminaBoxBackingReferences).mockResolvedValue([reference]);
  vi.mocked(materialApi.listLuminaBoxBackingMaterials).mockResolvedValue([whiteBacking, blackBacking]);
  vi.mocked(materialApi.listLuminaBoxMaterialFits).mockResolvedValue([]);
  vi.mocked(materialApi.startLuminaBoxMaterialFit).mockImplementation(async () => ({ ...gradientRun, dataset_id: dataset.dataset_id,
    dataset_revision: dataset.revision, fit_mode: "material", material_symbol: "R", reference_id: reference.reference_id, status: "complete" }));
  vi.mocked(materialApi.loadLuminaBoxMaterialFitResult).mockImplementation(async () => ({ status: "complete", estimated_rgb: [180, 50, 60], rmse_pp: 1,
    selected_record_ids: Object.values(dataset.selected_capture_ids) }));
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); if (originalSerial) Object.defineProperty(navigator, "serial", originalSerial); else Reflect.deleteProperty(navigator, "serial"); });

const backHome = () => screen.getByTestId("lumina-box-back-home");

describe("Lumina Box workspace with the real material panel", () => {
  it("keeps backing form input across a home round trip", async () => {
    render(<LuminaBoxWorkspace />);
    fireEvent.click(screen.getByTestId("lumina-box-home-backing"));
    const form = await screen.findByTestId("box-backing-create-form");
    fireEvent.change(screen.getByLabelText("耗材名称"), { target: { value: "My New White" } });

    fireEvent.click(backHome());
    await screen.findByTestId("lumina-box-home");
    fireEvent.click(screen.getByTestId("lumina-box-home-backing"));
    const again = await screen.findByTestId("box-backing-create-form");
    await waitFor(() => expect(again).toBeVisible());
    expect(within(again).getByLabelText("耗材名称")).toHaveValue("My New White");
    expect(form).toBe(again);
  });

  it("keeps material form input across a home round trip", async () => {
    useLuminaBoxMaterialNavigation.setState({ captureRequest: null });
    vi.mocked(captureApi.listBackedGradientDatasets).mockResolvedValue([]);
    render(<LuminaBoxWorkspace />);
    fireEvent.click(screen.getByTestId("lumina-box-home-material"));
    const form = await screen.findByTestId("box-material-create-form");
    fireEvent.change(within(form).getByLabelText("耗材名称"), { target: { value: "Half Typed" } });

    fireEvent.click(backHome());
    await screen.findByTestId("lumina-box-home");
    fireEvent.click(screen.getByTestId("lumina-box-home-material"));
    await waitFor(() => expect(form).toBeVisible());
    expect(within(form).getByLabelText("耗材名称")).toHaveValue("Half Typed");
  });

  it("loads a resume target requested while the material panel is already mounted, then returns home without bouncing", async () => {
    useLuminaBoxMaterialNavigation.setState({ captureRequest: { datasetId: dataset.dataset_id, materialSymbol: "R" } });
    render(<LuminaBoxWorkspace />);
    await screen.findByRole("heading", { name: "PETG Red" });

    act(() => { useLuminaBoxMaterialNavigation.getState().resumeCapture(other.dataset_id, "R"); });
    await screen.findByRole("heading", { name: "Other Material" });
    expect(captureApi.loadBackedGradientDataset).toHaveBeenCalledWith(other.dataset_id);
    await waitFor(() => expect(useLuminaBoxMaterialNavigation.getState().captureRequest).toBeNull());

    fireEvent.click(backHome());
    await screen.findByTestId("lumina-box-home");
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 300)); });
    expect(screen.getByTestId("lumina-box-home")).toBeInTheDocument();
    expect(screen.queryByTestId("lumina-box-back-home")).not.toBeInTheDocument();
    const resume = screen.getByTestId("lumina-box-home-resume");
    expect(resume).toHaveTextContent("Other Material");
    expect(resume).toHaveTextContent(/已测 \d+ \/ 14 片/);
    fireEvent.click(resume);
    expect(await screen.findByRole("heading", { name: "Other Material" })).toBeVisible();
  });

  it("loads a resume target requested while sitting on the home page", async () => {
    render(<LuminaBoxWorkspace />);
    await screen.findByTestId("lumina-box-home");
    act(() => { useLuminaBoxMaterialNavigation.getState().resumeCapture(other.dataset_id, "R"); });
    await screen.findByRole("heading", { name: "Other Material" });
    expect(captureApi.loadBackedGradientDataset).toHaveBeenCalledWith(other.dataset_id);
    await waitFor(() => expect(useLuminaBoxMaterialNavigation.getState().captureRequest).toBeNull());
  });

  it("lands on the material form from home when a backing dataset is loaded, and on the backing capture from the backing card", async () => {
    const backing = separateWhiteBacking();
    dataset = backing;
    vi.mocked(captureApi.listBackedGradientDatasets).mockResolvedValue([backing]);
    vi.mocked(captureApi.loadBackedGradientDataset).mockResolvedValue(backing);
    useLuminaBoxMaterialNavigation.setState({ captureRequest: { datasetId: backing.dataset_id, materialSymbol: "W" } });
    render(<LuminaBoxWorkspace />);
    await screen.findByTestId("box-material-measurements");
    expect(screen.getByRole("heading", { name: "采集背板" })).toBeInTheDocument();

    fireEvent.click(backHome());
    await screen.findByTestId("lumina-box-home");
    fireEvent.click(screen.getByTestId("lumina-box-home-material"));
    const materialForm = await screen.findByTestId("box-material-create-form");
    expect(materialForm).toBeVisible();
    expect(screen.getByRole("heading", { name: "采集新耗材" })).toBeInTheDocument();
    expect(screen.getByTestId("lumina-box-capture-step-1")).toHaveAttribute("data-state", "current");

    fireEvent.click(backHome());
    await screen.findByTestId("lumina-box-home");
    fireEvent.click(screen.getByTestId("lumina-box-home-resume"));
    await waitFor(() => expect(screen.getByTestId("box-material-measurements")).toBeVisible());
    expect(screen.getByRole("heading", { name: "采集背板" })).toBeInTheDocument();
  });

  it("separates resuming and starting another material on the task selection page", async () => {
    useLuminaBoxMaterialNavigation.setState({ captureRequest: { datasetId: dataset.dataset_id, materialSymbol: "R" } });
    render(<LuminaBoxWorkspace />);
    await screen.findByRole("heading", { name: "PETG Red" });
    expect(screen.queryByRole("button", { name: "新建耗材档案" })).not.toBeInTheDocument();
    fireEvent.click(backHome());
    expect(await screen.findByTestId("lumina-box-home-resume")).toHaveTextContent("PETG Red");
    fireEvent.click(screen.getByTestId("lumina-box-home-material"));
    const form = await screen.findByTestId("box-material-create-form");
    expect(form).toBeVisible();
    expect(within(form).getByLabelText("耗材名称")).toHaveValue("");
    fireEvent.click(backHome());
    expect(await screen.findByTestId("lumina-box-home-material")).not.toHaveTextContent("PETG Red");
    expect(screen.queryByTestId("lumina-box-home-resume")).not.toBeInTheDocument();
  });

  it("keeps an unsaved manual entry on its sample and blocks starting another capture", async () => {
    useLuminaBoxMaterialNavigation.setState({ captureRequest: { datasetId: dataset.dataset_id, materialSymbol: "R" } });
    render(<LuminaBoxWorkspace />);
    fireEvent.click(await screen.findByRole("button", { name: "手动输入" }));
    fireEvent.change(screen.getByLabelText("X"), { target: { value: "22" } });
    fireEvent.click(backHome());
    expect(await screen.findByTestId("lumina-box-home-material")).toBeDisabled();
    fireEvent.click(screen.getByTestId("lumina-box-home-resume"));
    expect(screen.getByLabelText("X")).toHaveValue(22);
  });

  it("lands on the resumed material capture even when its load is slow", async () => {
    render(<LuminaBoxWorkspace />);
    fireEvent.click(screen.getByTestId("lumina-box-home-material"));
    await screen.findByTestId("box-material-create-form");
    fireEvent.click(backHome());
    await screen.findByTestId("lumina-box-home");

    vi.mocked(captureApi.loadBackedGradientDataset).mockImplementation(async (id) => {
      if (id === other.dataset_id) await new Promise((resolve) => setTimeout(resolve, 300));
      return id === other.dataset_id ? other : dataset;
    });
    act(() => { useLuminaBoxMaterialNavigation.getState().resumeCapture(other.dataset_id, "R"); });
    await screen.findByRole("heading", { name: "Other Material" }, { timeout: 5000 });
    await waitFor(() => expect(screen.getByTestId("box-material-measurements")).toBeVisible());
    expect(screen.getByTestId("box-material-create-form")).not.toBeVisible();
    await waitFor(() => expect(useLuminaBoxMaterialNavigation.getState().captureRequest).toBeNull());
  });

  it("lands on the resumed backing capture even when its load is slow, with the backing toolbar action", async () => {
    const backing = separateWhiteBacking();
    useLuminaBoxMaterialNavigation.setState({ captureRequest: { datasetId: dataset.dataset_id, materialSymbol: "R" } });
    render(<LuminaBoxWorkspace />);
    await screen.findByRole("heading", { name: "PETG Red" });
    fireEvent.click(backHome());
    await screen.findByTestId("lumina-box-home");

    vi.mocked(captureApi.loadBackedGradientDataset).mockImplementation(async (id) => {
      if (id === backing.dataset_id) await new Promise((resolve) => setTimeout(resolve, 300));
      return id === backing.dataset_id ? backing : dataset;
    });
    act(() => { useLuminaBoxMaterialNavigation.getState().resumeCapture(backing.dataset_id, "W"); });
    await screen.findByRole("heading", { name: "采集背板" }, { timeout: 5000 });
    await waitFor(() => expect(screen.getByTestId("box-material-measurements")).toBeVisible());
    expect(screen.queryByTestId("box-material-create-form")).not.toBeVisible();
    const toolbar = within(screen.getByTestId("box-material-toolbar"));
    expect(toolbar.getByRole("button", { name: "新建背板档案" })).toBeInTheDocument();
    expect(toolbar.queryByRole("button", { name: "新建耗材档案" })).not.toBeInTheDocument();
  });
});
