import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import LuminaBoxMaterialPanel from "../components/LuminaBoxMaterialPanel";
import LuminaBoxWorkspace from "../components/LuminaBoxWorkspace";
import * as captureApi from "../api/luminaBoxBackedGradient";
import * as materialApi from "../api/luminaBoxMaterials";
import { parseLuminaBoxFrame, type LuminaBoxCaptureResult, type LuminaBoxMeasurement } from "../api/luminaBoxSerial";
import { useLuminaBoxBackedGradientSerialStore } from "../stores/luminaBoxBackedGradientSerialStore";
import { createLuminaBoxSerialStore } from "../stores/luminaBoxSerialStore";
import { useLuminaBoxMaterialNavigation } from "../stores/luminaBoxMaterialNavigation";
import { useConverterStore } from "../stores/converter";
import { DEFAULT_SETTINGS, useSettingsStore } from "../stores/settingsStore";
import { translations } from "../i18n/translations";
import { BACKED_GRADIENT_DRAFT_KEY, BACKED_GRADIENT_JOURNAL_KEY } from "../utils/luminaBoxBackedGradientCapture";
import { appendGradientCapture, completeGradientDataset, gradientDataset, gradientRun } from "./fixtures/backedGradient";
import wire from "./fixtures/lumina-box-seven-thickness-v3.jsonl?raw";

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

type Receiver = (value: LuminaBoxMeasurement) => LuminaBoxCaptureResult | Promise<LuminaBoxCaptureResult>;
let dataset: materialApi.LuminaBoxMaterialDataset;
let receiver: Receiver | null;
let scope = 0;
const reference = { reference_id: "reference-1", name: "PETG white / black", white_name: "KYNIX PETG White", black_name: "KYNIX PETG Black",
  source_dataset_id: "dataset-1", created_at: "2026-10-07T00:00:00Z" };
const whiteBacking: materialApi.LuminaBoxBackingMaterial = { material_id: "white-1", role: "W", name: "KYNIX PETG White", status: "ready" };
const blackBacking: materialApi.LuminaBoxBackingMaterial = { material_id: "black-1", role: "K", name: "KYNIX PETG Black", status: "ready" };
const chooseBackings = (white = "KYNIX PETG White", black = "KYNIX PETG Black") => {
  fireEvent.click(screen.getByRole("combobox", { name: "白色背板" }));
  fireEvent.click(screen.getByRole("option", { name: white }));
  fireEvent.click(screen.getByRole("combobox", { name: "黑色背板" }));
  fireEvent.click(screen.getByRole("option", { name: black }));
};
const mockScrollIntoView = () => {
  const targets: string[] = [];
  vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(function (this: HTMLElement) {
    targets.push(this.dataset.testid ?? this.tagName);
  });
  return targets;
};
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
  vi.resetAllMocks(); localStorage.clear(); dataset = singleMaterial(); receiver = null;
  useSettingsStore.setState({ ...DEFAULT_SETTINGS });
  useLuminaBoxMaterialNavigation.setState({ captureRequest: { datasetId: dataset.dataset_id, materialSymbol: "R" }, creationKind: "material", lastCaptureArchive: null, libraryProfileKind: "stage_a" });
  Object.defineProperty(navigator, "serial", { configurable: true, value: { requestPort: vi.fn() } });
  useLuminaBoxBackedGradientSerialStore.setState({ status: "disconnected", mode: "unknown", issue: null, captureId: "scope-0", pendingCount: 0,
    lastError: null, trace: [],
    connect: vi.fn((callback: Receiver) => { receiver = callback; useLuminaBoxBackedGradientSerialStore.setState({ status: "connected", mode: "reliable" }); }),
    disconnect: vi.fn(async () => undefined), replay: vi.fn(),
    resetCapture: vi.fn(() => useLuminaBoxBackedGradientSerialStore.setState({ captureId: `scope-${++scope}`, pendingCount: 0 })),
  });
  vi.mocked(captureApi.listBackedGradientDatasets).mockImplementation(async () => [dataset]);
  vi.mocked(captureApi.loadBackedGradientDataset).mockImplementation(async () => dataset);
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
  vi.mocked(materialApi.generateLuminaBoxCompatArchive).mockResolvedValue({ status: "ok", reused: false, material: {
    material_name: "PETG Red（Box 兼容）", directory_name: "Example/PETG Red（Box 兼容）", material_file_url: null, estimated_rgb: [30, 10, 12],
  } });
  vi.mocked(materialApi.saveLuminaBoxMaterialArchive).mockResolvedValue({ status: "ok", message: "Material saved", material: {
    material_name: "PETG Red", directory_name: "petg-red", material_file_url: "/api/files/red", estimated_rgb: [180, 50, 60],
  } });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); if (originalSerial) Object.defineProperty(navigator, "serial", originalSerial); else Reflect.deleteProperty(navigator, "serial"); });

describe("Lumina Box material workflow", () => {
  it("keeps keyboard focus separate from the armed USB backing and advances only after a saved XYZ triple", async () => {
    delete dataset.selected_capture_ids["R:W:0.24"];
    delete dataset.selected_capture_ids["R:K:0.16"];
    render(<LuminaBoxMaterialPanel />);
    const start = await screen.findByTestId("box-material-cell-R:W:0.08");
    start.focus();
    fireEvent.keyDown(start, { key: "ArrowRight" });
    expect(screen.getByTestId("box-material-cell-R:K:0.08")).toHaveFocus();
    expect(start).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByRole("button", { name: "定位待测样片" }));
    const selected = screen.getByTestId("box-material-cell-R:W:0.24");
    expect(selected).toHaveFocus();
    expect(selected).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByRole("button", { name: "手动输入" }));
    const x = screen.getByLabelText("X");
    expect(x).toHaveFocus();
    fireEvent.paste(x, { clipboardData: { getData: () => "5, -7, 12" } });
    expect(x).toHaveValue(null);
    expect(screen.getByRole("button", { name: "保存并下一片" })).toBeDisabled();
    fireEvent.paste(x, { clipboardData: { getData: () => "0\t101.55\t6.8" } });
    expect(screen.getByLabelText("Y")).toHaveValue(101.55);
    fireEvent.click(screen.getByRole("button", { name: "保存并下一片" }));
    await waitFor(() => expect(screen.getByTestId("box-material-cell-R:K:0.16")).toHaveAttribute("aria-pressed", "true"));
    expect(captureApi.saveBackedGradientCapture).toHaveBeenCalledWith(dataset.dataset_id, expect.objectContaining({
      backing: "W", overlay_mm: .24, reflectance_percent_xyz: [0, 101.55, 6.8],
    }));
    expect(x).toHaveFocus();
    expect(x).toHaveValue(null);
    expect(screen.queryByRole("button", { name: "保存并下一片" })).not.toBeInTheDocument();
    expect(screen.getByTestId("lumina-box-progress-bar")).toHaveTextContent("13 / 14");
  });

  it("does not advance the sample or duplicate a manual save while a failed reading is pending", async () => {
    delete dataset.selected_capture_ids["R:W:0.08"];
    delete dataset.selected_capture_ids["R:W:0.16"];
    vi.mocked(captureApi.saveBackedGradientCapture).mockRejectedValueOnce(new Error("offline"));
    render(<LuminaBoxMaterialPanel />);
    fireEvent.click(await screen.findByRole("button", { name: "手动输入" }));
    fireEvent.paste(screen.getByLabelText("X"), { clipboardData: { getData: () => "1, 2, 3" } });
    fireEvent.click(screen.getByRole("button", { name: "保存并下一片" }));
    const retry = await screen.findByRole("button", { name: "重试" });
    expect(screen.getByTestId("box-material-failed-samples")).toHaveTextContent("白底 · 0.08 mm");
    expect(screen.getByLabelText("Y")).toHaveValue(2);
    expect(screen.getByTestId("box-material-cell-R:W:0.08")).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "保存读数" })).toBeDisabled();
    fireEvent.click(retry);
    await waitFor(() => expect(screen.getByLabelText("X")).toHaveValue(null));
    const requests = vi.mocked(captureApi.saveBackedGradientCapture).mock.calls;
    expect(requests).toHaveLength(2);
    expect(requests[0]).toEqual(requests[1]);
    fireEvent.click(screen.getByRole("button", { name: "定位待测样片" }));
    expect(screen.getByTestId("box-material-cell-R:W:0.16")).toHaveAttribute("aria-pressed", "true");
  });

  it("keeps an active manual draft on its own row when a device reading arrives at a different thickness", async () => {
    render(<LuminaBoxMaterialPanel />);
    fireEvent.click(await screen.findByRole("button", { name: "连接 Lumina Box" }));
    fireEvent.click(screen.getByRole("button", { name: "手动输入" }));
    fireEvent.change(screen.getByLabelText("X"), { target: { value: "35" } });
    await act(async () => {
      await receiver!({ protocol: "lumina-box", version: 2, type: "measurement", measurement_id: "device-other",
        thickness_mm: .32, mode: "reflect", reflectance_xyz: [25, 26, 27] });
    });
    expect(screen.getByTestId("box-material-cell-R:W:0.32")).toHaveTextContent("25.00");
    expect(screen.getByTestId("box-material-cell-R:W:0.08")).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByTestId("box-material-current-sample")).toHaveTextContent("白底 · 0.08 mm");
    expect(screen.getByLabelText("X")).toHaveValue(35);
  });

  it("fills only blank identifiers on a pair and leaves the black filament name and brand untouched", async () => {
    useLuminaBoxMaterialNavigation.setState({ captureRequest: null });
    vi.mocked(materialApi.listLuminaBoxBackingMaterials).mockResolvedValue([]);
    render(<LuminaBoxMaterialPanel />);
    const white = within(await screen.findByRole("group", { name: "白色耗材" }));
    const black = within(screen.getByRole("group", { name: "黑色耗材" }));
    fireEvent.change(white.getByLabelText("品牌"), { target: { value: "First" } });
    fireEvent.change(white.getByLabelText("材质"), { target: { value: "PETG" } });
    fireEvent.change(black.getByLabelText("耗材名称"), { target: { value: "Graphite" } });
    fireEvent.change(black.getByLabelText("品牌"), { target: { value: "Second" } });
    fireEvent.click(black.getByRole("button", { name: translations.lumina_box_pair_copy.zh }));
    expect(black.getByLabelText("材质")).toHaveValue("PETG");
    expect(black.getByLabelText("品牌")).toHaveValue("Second");
    expect(black.getByLabelText("耗材名称")).toHaveValue("Graphite");
    expect(screen.getByRole("button", { name: "开始采集白色耗材" })).toBeDisabled();
  });

  it("stays in the Box flow after saving the universal profile, without a conversion jump", async () => {
    const before = useConverterStore.getState();
    render(<LuminaBoxMaterialPanel />);
    fireEvent.click(await screen.findByRole("button", { name: "计算耗材数据" }));
    fireEvent.click(await screen.findByTestId("box-material-save-universal"));
    expect(await screen.findByText(translations.lumina_box_material_compat_saved.zh)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "使用通用档案转换" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "使用高精度档案转换" })).not.toBeInTheDocument();
    // Still in the Box capture flow; saving must not jump to or reseat the
    // image-conversion selection.
    expect(screen.getByTestId("box-material-measurements")).toBeInTheDocument();
    expect(useConverterStore.getState().selectedMaterialDirNames).toEqual(before.selectedMaterialDirNames);
    expect(useConverterStore.getState().source_version).toBe(before.source_version);
    expect(materialApi.generateLuminaBoxCompatArchive).toHaveBeenCalledWith(dataset.dataset_id);
  });

  it("stays in the Box flow after saving the high-precision profile, without a conversion jump", async () => {
    const before = useConverterStore.getState();
    render(<LuminaBoxMaterialPanel />);
    fireEvent.click(await screen.findByRole("button", { name: "计算耗材数据" }));
    fireEvent.click(await screen.findByRole("button", { name: "保存高精度耗材档案" }));
    expect(await screen.findByText(translations.lumina_box_material_saved.zh)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "使用高精度档案转换" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "使用通用档案转换" })).not.toBeInTheDocument();
    expect(screen.getByTestId("box-material-measurements")).toBeInTheDocument();
    expect(useConverterStore.getState().selectedMaterialDirNames).toEqual(before.selectedMaterialDirNames);
    expect(useConverterStore.getState().source_version).toBe(before.source_version);
  });

  it("ignores a late universal save after a device reading invalidates its calculation", async () => {
    let resolve!: (value: materialApi.LuminaBoxCompatArchive) => void;
    vi.mocked(materialApi.generateLuminaBoxCompatArchive).mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    render(<LuminaBoxMaterialPanel />);
    fireEvent.click(await screen.findByRole("button", { name: "连接 Lumina Box" }));
    fireEvent.click(screen.getByRole("button", { name: "计算耗材数据" }));
    fireEvent.click(await screen.findByTestId("box-material-save-universal"));
    await act(async () => {
      await receiver!({ protocol: "lumina-box", version: 2, type: "measurement", measurement_id: "changed",
        thickness_mm: .32, mode: "reflect", reflectance_xyz: [25, 26, 27] });
    });
    await act(async () => resolve({ status: "ok", reused: false, material: {
      material_name: "Old Red", directory_name: "old-red", material_file_url: null, estimated_rgb: [30, 10, 12],
    } }));
    expect(screen.getByText(translations.lumina_box_material_updated.zh)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "重新计算耗材数据" }));
    await screen.findByTestId("box-material-save-universal");
    expect(screen.queryByText(translations.lumina_box_material_compat_saved.zh)).not.toBeInTheDocument();
  });
  it("defaults to a new profile even after restoring the previous material's selection", async () => {
    useLuminaBoxMaterialNavigation.setState({ captureRequest: null });
    localStorage.setItem(BACKED_GRADIENT_DRAFT_KEY, JSON.stringify({ datasetId: dataset.dataset_id,
      target: { material_symbol: "R", backing: "W", sample_role: "coated" }, manualThickness: "0.08",
      manualXYZ: ["", "", ""], sampleName: "", notes: "" }));
    const view = render(<LuminaBoxMaterialPanel />);
    expect(await screen.findByTestId("box-material-create-form")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Lumina Box 耗材采集" })).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "新建耗材档案" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "采集新耗材" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "新建耗材档案" })).toBeInTheDocument();
    const toolbar = within(screen.getByTestId("box-material-toolbar"));
    expect(toolbar.queryByRole("button", { name: "新建耗材档案" })).not.toBeInTheDocument();
    expect(toolbar.queryByRole("button", { name: "采集背板信息" })).not.toBeInTheDocument();
    expect(toolbar.queryByRole("button", { name: "连接 Lumina Box" })).not.toBeInTheDocument();
    await waitFor(() => expect(captureApi.loadBackedGradientDataset).toHaveBeenCalledWith(dataset.dataset_id));
    expect(screen.getByLabelText("耗材名称")).toHaveValue("");
    expect(screen.queryByTestId("box-material-measurements")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "连接 Lumina Box" })).not.toBeInTheDocument();
    view.unmount();
    useLuminaBoxMaterialNavigation.setState({ captureRequest: { datasetId: dataset.dataset_id, materialSymbol: "R" } });
    const resumed = render(<LuminaBoxMaterialPanel />);
    await screen.findByTestId("box-material-measurements");
    // The form stays mounted but hidden so a round trip cannot lose inputs.
    expect(screen.getByTestId("box-material-create-form")).not.toBeVisible();
    resumed.unmount();
    render(<LuminaBoxMaterialPanel />);
    expect(await screen.findByTestId("box-material-create-form")).toBeInTheDocument();
    expect(screen.queryByTestId("box-material-measurements")).not.toBeInTheDocument();
  });

  it("retains unsaved manual readings while opening the new-profile form by default", async () => {
    useLuminaBoxMaterialNavigation.setState({ captureRequest: null });
    localStorage.setItem(BACKED_GRADIENT_DRAFT_KEY, JSON.stringify({ datasetId: dataset.dataset_id,
      target: { material_symbol: "R", backing: "K", sample_role: "coated" }, manualThickness: "0.64",
      manualXYZ: ["0", "102.4", "3.2"], sampleName: "", notes: "" }));
    render(<LuminaBoxMaterialPanel />);
    await screen.findByRole("button", { name: "取消" });
    expect(await screen.findByTestId("box-material-create-form")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    await screen.findByTestId("box-material-measurements");
    expect(screen.getByLabelText("X")).toHaveValue(0);
    expect(screen.getByLabelText("Y")).toHaveValue(102.4);
    expect(screen.getByLabelText("Z")).toHaveValue(3.2);
  });

  it("shows the original unsaved material instead of assigning its readings or identity to a requested archive", async () => {
    const requested = { ...singleMaterial(), dataset_id: "other-material", name: "Other dataset" };
    useLuminaBoxMaterialNavigation.setState({ captureRequest: { datasetId: requested.dataset_id, materialSymbol: "R",
      archive: { name: "Other archive", brand: "Other brand", material_type: "PLA", directoryName: "other-archive" } } });
    vi.mocked(captureApi.listBackedGradientDatasets).mockResolvedValue([dataset, requested]);
    vi.mocked(captureApi.loadBackedGradientDataset).mockImplementation(async (id) => id === requested.dataset_id ? requested : dataset);
    localStorage.setItem(BACKED_GRADIENT_DRAFT_KEY, JSON.stringify({ datasetId: dataset.dataset_id,
      target: { material_symbol: "R", backing: "K", sample_role: "coated" }, manualThickness: "0.64",
      manualXYZ: ["0", "102.4", "3.2"], sampleName: "", notes: "" }));
    const view = render(<LuminaBoxMaterialPanel />);
    await screen.findByTestId("box-material-measurements");
    expect(screen.getByRole("heading", { name: "PETG Red" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Other archive" })).not.toBeInTheDocument();
    expect(screen.getByTestId("box-material-current-sample")).toHaveTextContent("黑底 · 0.64 mm");
    expect(screen.getByLabelText("X")).toHaveValue(0);
    expect(screen.getByText("手工读数尚未保存。请先保存或清空输入，再换样片或生成色卡。")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "保存读数" }));
    await waitFor(() => expect(captureApi.saveBackedGradientCapture).toHaveBeenCalledWith("dataset-1",
      expect.objectContaining({ material_symbol: "R", backing: "K", overlay_mm: .64, reflectance_percent_xyz: [0, 102.4, 3.2] })));
    await waitFor(() => expect(JSON.parse(localStorage.getItem(BACKED_GRADIENT_DRAFT_KEY)!).manualXYZ).toEqual(["", "", ""]));
    view.unmount();
    useLuminaBoxMaterialNavigation.setState({ captureRequest: { datasetId: requested.dataset_id, materialSymbol: "R",
      archive: { name: "Other archive", brand: "Other brand", material_type: "PLA", directoryName: "other-archive" } } });
    render(<LuminaBoxMaterialPanel />);
    await screen.findByRole("heading", { name: "Other archive" });
  });

  it("allows one material's fourteen readings to generate and save an archive", async () => {
    render(<LuminaBoxMaterialPanel />);
    await screen.findByTestId("box-material-measurements");
    await waitFor(() => expect(screen.getByRole("button", { name: "计算耗材数据" })).not.toBeDisabled());
    expect(screen.getByTestId("lumina-box-progress-bar")).toHaveTextContent("14 / 14");
    expect(within(screen.getByTestId("box-material-measurements")).getAllByRole("button")).toHaveLength(14);
    expect(screen.queryByText("补收未确认数据")).not.toBeInTheDocument();
    expect(screen.queryByTestId("lumina-box-connection-diagnostics")).not.toBeInTheDocument();
    expect(screen.queryByText("内部验证档")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "保存高精度耗材档案" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "保存通用耗材档案" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "同时保存两种档案" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "计算耗材数据" }));
    await screen.findByRole("button", { name: "保存高精度耗材档案" });
    expect(screen.getByRole("button", { name: "保存通用耗材档案" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "同时保存两种档案" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "重新计算耗材数据" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "计算耗材数据" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "生成新版档案" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "保存到耗材库" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "生成旧版兼容档案" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "重新生成" })).not.toBeInTheDocument();
    expect(materialApi.startLuminaBoxMaterialFit).toHaveBeenCalledWith(dataset.dataset_id, false, "R", reference.reference_id);
    fireEvent.click(screen.getByRole("button", { name: "保存高精度耗材档案" }));
    await screen.findByText(translations.lumina_box_material_saved.zh);
    expect(materialApi.generateLuminaBoxCompatArchive).not.toHaveBeenCalled();
    expect(materialApi.saveLuminaBoxMaterialArchive).toHaveBeenCalledWith(gradientRun.fit_id, expect.objectContaining({ name: "PETG Red", overwrite: false }));
  });

  it("walks the four capture steps with real state and drops back to calculate when a reading changes", async () => {
    useLuminaBoxMaterialNavigation.setState({ captureRequest: null });
    vi.mocked(captureApi.listBackedGradientDatasets).mockResolvedValue([]);
    vi.mocked(materialApi.createLuminaBoxMaterialDataset).mockResolvedValue(dataset);
    const stepState = (step: number) => screen.getByTestId(`lumina-box-capture-step-${step}`);
    render(<LuminaBoxMaterialPanel />);
    await screen.findByTestId("box-material-create-form");
    expect(stepState(1)).toHaveAttribute("data-state", "current");
    expect(stepState(1)).toHaveAttribute("aria-current", "step");
    expect(stepState(1).querySelector(".sr-only")).toHaveTextContent("当前步骤");
    expect(stepState(2)).toHaveAttribute("data-state", "upcoming");
    expect(stepState(3)).toHaveAttribute("data-state", "upcoming");
    expect(stepState(4)).toHaveAttribute("data-state", "upcoming");
    const visibleSteps = screen.getByTestId("lumina-box-capture-steps").cloneNode(true) as HTMLElement;
    visibleSteps.querySelectorAll(".sr-only").forEach((node) => node.remove());
    expect(visibleSteps.textContent).not.toContain("当前是第 1 步：填写信息");
    expect(visibleSteps.textContent).not.toContain("当前步骤");
    expect(visibleSteps.textContent).not.toContain("未开始");

    fireEvent.change(screen.getByLabelText("耗材名称"), { target: { value: "Step Material" } });
    chooseBackings();
    fireEvent.click(screen.getByRole("button", { name: "开始采集" }));
    await screen.findByTestId("box-material-measurements");
    // All fourteen readings are present but nothing is calculated yet.
    expect(stepState(1)).toHaveAttribute("data-state", "completed");
    expect(stepState(2)).toHaveAttribute("data-state", "completed");
    expect(stepState(3)).toHaveAttribute("data-state", "current");
    expect(screen.queryByRole("button", { name: "保存通用耗材档案" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "计算耗材数据" }));
    await screen.findByRole("button", { name: "保存高精度耗材档案" });
    expect(stepState(4)).toHaveAttribute("data-state", "current");
    expect(stepState(3)).toHaveAttribute("data-state", "completed");
    expect(screen.getByRole("button", { name: "保存通用耗材档案" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "同时保存两种档案" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "重新计算耗材数据" })).toBeInTheDocument();

    // Changing a reading invalidates the fresh result: back to calculate, saves hidden.
    fireEvent.click(screen.getByRole("button", { name: "黑底 0.24 mm" }));
    fireEvent.click(screen.getByRole("button", { name: "手动输入" }));
    ["20", "10", "3"].forEach((value, index) => fireEvent.change(screen.getByLabelText(["X", "Y", "Z"][index]), { target: { value } }));
    fireEvent.click(screen.getByRole("button", { name: "保存读数" }));
    await waitFor(() => expect(stepState(3)).toHaveAttribute("data-state", "current"));
    expect(stepState(4)).toHaveAttribute("data-state", "upcoming");
    expect(screen.getByText(translations.lumina_box_material_updated.zh)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "保存高精度耗材档案" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "保存通用耗材档案" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "同时保存两种档案" })).not.toBeInTheDocument();

    vi.mocked(materialApi.startLuminaBoxMaterialFit).mockResolvedValueOnce({ ...gradientRun, fit_id: "recalc-fit",
      dataset_id: dataset.dataset_id, dataset_revision: dataset.revision, fit_mode: "material",
      material_symbol: "R", reference_id: reference.reference_id, status: "complete" });
    const recalculate = screen.getByRole("button", { name: "重新计算耗材数据" });
    await waitFor(() => expect(recalculate).not.toBeDisabled());
    fireEvent.click(recalculate);
    await screen.findByRole("button", { name: "保存高精度耗材档案" }, { timeout: 3000 });
    expect(stepState(4)).toHaveAttribute("data-state", "current");
    expect(screen.getByRole("button", { name: "保存通用耗材档案" })).toBeInTheDocument();
  });

  it("returns to entered details from the save stage and back without rebuilding, recalculating, or saving", async () => {
    const selectedBefore = { ...dataset.selected_capture_ids };
    render(<LuminaBoxMaterialPanel />);
    await screen.findByTestId("box-material-measurements");
    fireEvent.click(screen.getByRole("button", { name: "计算耗材数据" }));
    await screen.findByRole("button", { name: "保存高精度耗材档案" });
    expect(screen.getByTestId("lumina-box-capture-step-4")).toHaveAttribute("data-state", "current");
    const fitCalls = vi.mocked(materialApi.startLuminaBoxMaterialFit).mock.calls.length;
    const stepButton = (step: number, name: RegExp) =>
      within(screen.getByTestId(`lumina-box-capture-step-${step}`)).getByRole("button", { name });

    // Step 1 takes the user back to the original form with its fields intact:
    // entered name and bound backings are prefilled, not blank.
    fireEvent.click(stepButton(1, /填写信息/));
    const form = await screen.findByTestId("box-material-create-form");
    await waitFor(() => expect(form).toBeVisible());
    expect(screen.getByRole("heading", { name: translations.lumina_box_reconfigure_backing.zh })).toBeInTheDocument();
    expect(within(form).getByLabelText("耗材名称")).toHaveValue("PETG Red");
    expect(within(form).getByRole("combobox", { name: "白色背板" })).toHaveTextContent("KYNIX PETG White");
    expect(within(form).getByRole("combobox", { name: "黑色背板" })).toHaveTextContent("KYNIX PETG Black");
    expect(screen.getByTestId("lumina-box-capture-step-1")).toHaveAttribute("data-state", "current");
    // Merely viewing the form rebuilt nothing and triggered nothing.
    expect(materialApi.createLuminaBoxMaterialDataset).not.toHaveBeenCalled();
    expect(vi.mocked(materialApi.startLuminaBoxMaterialFit).mock.calls.length).toBe(fitCalls);
    expect(materialApi.saveLuminaBoxMaterialArchive).not.toHaveBeenCalled();
    expect(materialApi.generateLuminaBoxCompatArchive).not.toHaveBeenCalled();
    expect(dataset.selected_capture_ids).toEqual(selectedBefore);

    // Editing then cancelling discards only the edits, never the readings,
    // and the fresh result is still there to save afterwards.
    fireEvent.change(within(form).getByLabelText("耗材名称"), { target: { value: "Discarded Edit" } });
    fireEvent.click(within(form).getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.getByTestId("box-material-measurements")).toBeVisible());
    expect(screen.getByTestId("lumina-box-progress-bar")).toHaveTextContent("14 / 14");
    expect(materialApi.createLuminaBoxMaterialDataset).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "保存高精度耗材档案" })).toBeInTheDocument();

    // Step 2 likewise returns to the readings without side effects.
    fireEvent.click(stepButton(1, /填写信息/));
    await waitFor(() => expect(screen.getByTestId("box-material-create-form")).toBeVisible());
    fireEvent.click(within(screen.getByTestId("lumina-box-capture-step-2")).getByRole("button", { name: /采集读数/ }));
    await waitFor(() => expect(screen.getByTestId("box-material-measurements")).toBeVisible());
    expect(screen.getByTestId("lumina-box-progress-bar")).toHaveTextContent("14 / 14");
    expect(materialApi.createLuminaBoxMaterialDataset).not.toHaveBeenCalled();
    expect(vi.mocked(materialApi.startLuminaBoxMaterialFit).mock.calls.length).toBe(fitCalls);
    expect(materialApi.saveLuminaBoxMaterialArchive).not.toHaveBeenCalled();
    expect(dataset.selected_capture_ids).toEqual(selectedBefore);
  });

  it("jumps from entered details straight to the save area and back, keeping unconfirmed edits", async () => {
    const targets = mockScrollIntoView();
    const selectedBefore = { ...dataset.selected_capture_ids };
    render(<LuminaBoxMaterialPanel />);
    await screen.findByTestId("box-material-measurements");
    fireEvent.click(screen.getByRole("button", { name: "计算耗材数据" }));
    await screen.findByRole("button", { name: "保存高精度耗材档案" });
    const fitCalls = vi.mocked(materialApi.startLuminaBoxMaterialFit).mock.calls.length;
    const stepButton = (step: number, name: RegExp) =>
      within(screen.getByTestId(`lumina-box-capture-step-${step}`)).getByRole("button", { name });

    fireEvent.click(stepButton(1, /填写信息/));
    const form = await screen.findByTestId("box-material-create-form");
    await waitFor(() => expect(form).toBeVisible());
    fireEvent.change(within(form).getByLabelText("耗材名称"), { target: { value: "Edited Name" } });
    targets.length = 0;

    // Straight from step 1 to step 4: after rendering, the save area is
    // scrolled into view without calculating or saving anything.
    fireEvent.click(stepButton(4, /保存档案/));
    await waitFor(() => expect(screen.getByTestId("box-material-measurements")).toBeVisible());
    await waitFor(() => expect(targets).toContain("box-material-result"));
    expect(screen.getByTestId("lumina-box-capture-step-4")).toHaveAttribute("data-state", "current");
    expect(materialApi.createLuminaBoxMaterialDataset).not.toHaveBeenCalled();
    expect(vi.mocked(materialApi.startLuminaBoxMaterialFit).mock.calls.length).toBe(fitCalls);
    expect(materialApi.saveLuminaBoxMaterialArchive).not.toHaveBeenCalled();
    expect(materialApi.generateLuminaBoxCompatArchive).not.toHaveBeenCalled();
    expect(dataset.selected_capture_ids).toEqual(selectedBefore);
    expect(screen.getByRole("button", { name: "保存高精度耗材档案" })).toBeInTheDocument();

    // Returning to step 1 restores the unconfirmed edit instead of resetting it.
    fireEvent.click(stepButton(1, /填写信息/));
    await waitFor(() => expect(screen.getByTestId("box-material-create-form")).toBeVisible());
    expect(within(screen.getByTestId("box-material-create-form")).getByLabelText("耗材名称")).toHaveValue("Edited Name");

    // Back to step 4, then the explicit edit entry re-prefills the captured
    // info (cancel semantics), discarding the unconfirmed edit.
    fireEvent.click(stepButton(4, /保存档案/));
    await waitFor(() => expect(screen.getByTestId("box-material-measurements")).toBeVisible());
    fireEvent.click(screen.getByRole("button", { name: translations.lumina_box_reconfigure_backing.zh }));
    await waitFor(() => expect(screen.getByTestId("box-material-create-form")).toBeVisible());
    expect(within(screen.getByTestId("box-material-create-form")).getByLabelText("耗材名称")).toHaveValue("PETG Red");
  });

  it("jumps from entered details to the calculate area without calculating, and scrolls between areas on the capture page", async () => {
    const targets = mockScrollIntoView();
    render(<LuminaBoxMaterialPanel />);
    await screen.findByTestId("box-material-measurements");
    const stepButton = (step: number, name: RegExp) =>
      within(screen.getByTestId(`lumina-box-capture-step-${step}`)).getByRole("button", { name });

    // Complete readings but nothing calculated yet: step 3 is the current stage.
    fireEvent.click(stepButton(1, /填写信息/));
    const form = await screen.findByTestId("box-material-create-form");
    await waitFor(() => expect(form).toBeVisible());
    fireEvent.change(within(form).getByLabelText("耗材名称"), { target: { value: "Edited Name" } });
    targets.length = 0;
    fireEvent.click(stepButton(3, /计算数据/));
    await waitFor(() => expect(screen.getByTestId("box-material-measurements")).toBeVisible());
    await waitFor(() => expect(targets).toContain("box-material-calculate"));
    expect(screen.getByTestId("lumina-box-capture-step-3")).toHaveAttribute("data-state", "current");
    expect(materialApi.startLuminaBoxMaterialFit).not.toHaveBeenCalled();
    expect(materialApi.createLuminaBoxMaterialDataset).not.toHaveBeenCalled();

    // The unconfirmed edit survives the step round trip.
    fireEvent.click(stepButton(1, /填写信息/));
    await waitFor(() => expect(screen.getByTestId("box-material-create-form")).toBeVisible());
    expect(within(screen.getByTestId("box-material-create-form")).getByLabelText("耗材名称")).toHaveValue("Edited Name");
    fireEvent.click(within(screen.getByTestId("box-material-create-form")).getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.getByTestId("box-material-measurements")).toBeVisible());

    // Calculate for real, then move between areas directly on the capture page.
    fireEvent.click(screen.getByRole("button", { name: "计算耗材数据" }));
    await screen.findByRole("button", { name: "保存高精度耗材档案" });
    targets.length = 0;
    fireEvent.click(stepButton(3, /计算数据/));
    await waitFor(() => expect(targets).toContain("box-material-calculate"));
    targets.length = 0;
    fireEvent.click(stepButton(2, /采集读数/));
    await waitFor(() => expect(targets).toContain("box-material-measurements"));
    // Direct area jumps never recalculate or save on their own.
    expect(vi.mocked(materialApi.startLuminaBoxMaterialFit).mock.calls.length).toBe(1);
    expect(materialApi.saveLuminaBoxMaterialArchive).not.toHaveBeenCalled();
    expect(materialApi.generateLuminaBoxCompatArchive).not.toHaveBeenCalled();
  });

  it("edits name, brand, and material type from step 1 while keeping the bound backings", async () => {
    dataset = { ...dataset, brand: "KYNIX", material_type: "PETG" };
    vi.mocked(materialApi.createLuminaBoxMaterialDataset).mockResolvedValue(dataset);
    render(<LuminaBoxMaterialPanel />);
    await screen.findByTestId("box-material-measurements");
    fireEvent.click(within(screen.getByTestId("lumina-box-capture-step-1")).getByRole("button", { name: /填写信息/ }));
    const form = await screen.findByTestId("box-material-create-form");
    await waitFor(() => expect(form).toBeVisible());
    // Every originally entered field is prefilled, not only the backings.
    expect(within(form).getByLabelText("耗材名称")).toHaveValue("PETG Red");
    expect(within(form).getByLabelText("品牌")).toHaveValue("KYNIX");
    expect(within(form).getByRole("combobox", { name: "材质" })).toHaveTextContent("PETG");
    expect(within(form).getByRole("combobox", { name: "白色背板" })).toHaveTextContent("KYNIX PETG White");
    expect(within(form).getByRole("combobox", { name: "黑色背板" })).toHaveTextContent("KYNIX PETG Black");
    fireEvent.change(within(form).getByLabelText("耗材名称"), { target: { value: "PETG Blue" } });
    fireEvent.change(within(form).getByLabelText("品牌"), { target: { value: "NewBrand" } });
    fireEvent.click(within(form).getByRole("combobox", { name: "材质" }));
    fireEvent.click(screen.getByRole("option", { name: "PLA" }));
    fireEvent.click(within(form).getByRole("button", { name: "开始采集" }));
    await waitFor(() => expect(materialApi.createLuminaBoxMaterialDataset).toHaveBeenCalledWith({
      name: "PETG Blue", brand: "NewBrand", material_type: "PLA",
      white_backing_id: "white-1", black_backing_id: "black-1",
    }));
  });

  it("keeps unreached steps non-clickable and locks going back while a manual reading is unsaved", async () => {
    const partial = singleMaterial();
    delete partial.selected_capture_ids["R:K:0.16"];
    dataset = partial;
    render(<LuminaBoxMaterialPanel />);
    await screen.findByTestId("box-material-measurements");
    // Steps 3 and 4 have not been reached: no buttons to bypass prerequisites.
    expect(within(screen.getByTestId("lumina-box-capture-step-3")).queryByRole("button")).not.toBeInTheDocument();
    expect(within(screen.getByTestId("lumina-box-capture-step-4")).queryByRole("button")).not.toBeInTheDocument();
    const backToInfo = () => within(screen.getByTestId("lumina-box-capture-step-1")).getByRole("button", { name: /填写信息/ });
    expect(backToInfo()).not.toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "手动输入" }));
    fireEvent.change(screen.getByLabelText("X"), { target: { value: "12" } });
    expect(backToInfo()).toBeDisabled();
    expect(screen.getByRole("button", { name: translations.lumina_box_reconfigure_backing.zh })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: translations.lumina_box_material_cancel_entry.zh }));
    expect(backToInfo()).not.toBeDisabled();
  });

  it("keeps the edited-details submit blocked until required fields are valid again", async () => {
    render(<LuminaBoxMaterialPanel />);
    await screen.findByTestId("box-material-measurements");
    fireEvent.click(screen.getByRole("button", { name: translations.lumina_box_reconfigure_backing.zh }));
    const form = await screen.findByTestId("box-material-create-form");
    await waitFor(() => expect(form).toBeVisible());
    expect(within(form).getByLabelText("耗材名称")).toHaveValue("PETG Red");
    expect(within(form).getByRole("button", { name: "开始采集" })).not.toBeDisabled();
    fireEvent.change(within(form).getByLabelText("耗材名称"), { target: { value: "" } });
    expect(within(form).getByRole("button", { name: "开始采集" })).toBeDisabled();
    expect(materialApi.createLuminaBoxMaterialDataset).not.toHaveBeenCalled();
  });

  it("shows step two while readings are still missing", async () => {
    const partial = singleMaterial();
    delete partial.selected_capture_ids["R:K:0.16"];
    dataset = partial;
    render(<LuminaBoxMaterialPanel />);
    await screen.findByTestId("box-material-measurements");
    expect(screen.getByTestId("lumina-box-capture-step-2")).toHaveAttribute("data-state", "current");
    expect(screen.getByTestId("lumina-box-capture-step-1")).toHaveAttribute("data-state", "completed");
    expect(screen.getByTestId("lumina-box-capture-step-3")).toHaveAttribute("data-state", "upcoming");
    expect(screen.getByTestId("box-material-remaining-hint")).toBeInTheDocument();
  });

  it("allows an explicit device change only after pending readings have been handled", async () => {
    render(<LuminaBoxMaterialPanel />);
    await screen.findByTestId("box-material-measurements");
    const serial = useLuminaBoxBackedGradientSerialStore;
    const previous = serial.getState().captureId;
    act(() => serial.setState({ issue: "wrong_device", pendingCount: 1 }));
    const change = screen.getByRole("button", { name: translations.lumina_box_serial_new_batch.zh });
    expect(change).toBeDisabled();
    expect(serial.getState().captureId).toBe(previous);
    act(() => serial.setState({ pendingCount: 0 }));
    fireEvent.click(change);
    expect(serial.getState().captureId).not.toBe(previous);
    expect(serial.getState().connect).toHaveBeenCalledOnce();
    expect(JSON.parse(localStorage.getItem(BACKED_GRADIENT_JOURNAL_KEY)!).scope).toMatchObject({
      datasetId: dataset.dataset_id, captureId: serial.getState().captureId,
    });
  });

  it.each(["connection_failed", "connection_lost", "operation_timeout", "wrong_device", "device_not_functioning"] as const)(
    "shows the specific connection error and its diagnostics for %s", async (issue) => {
      render(<LuminaBoxMaterialPanel />);
      await screen.findByTestId("box-material-measurements");
      const lastError = `Native serial failure: ${issue}`;
      const trace = [{ at: 100, event: "open_failed", detail: lastError }];
      act(() => useLuminaBoxBackedGradientSerialStore.setState({ issue, lastError, trace }));
      expect(screen.getByText(translations[`lumina_box_serial_${issue}`].zh)).toBeInTheDocument();
      expect(screen.getByTestId("lumina-box-connection-diagnostics")).toBeInTheDocument();
      expect(screen.queryByTestId("lumina-box-diagnostics-text")).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: translations.lumina_box_serial_diagnostics_view.zh }));
      const diagnostics = JSON.parse((screen.getByTestId("lumina-box-diagnostics-text") as HTMLTextAreaElement).value);
      expect(diagnostics).toEqual(expect.objectContaining({ issue, lastError, trace }));
      expect(screen.getByRole("button", { name: translations.lumina_box_serial_connect.zh })).not.toBeDisabled();
      act(() => useLuminaBoxBackedGradientSerialStore.setState({ issue: null }));
      expect(screen.queryByTestId("lumina-box-connection-diagnostics")).not.toBeInTheDocument();
    },
  );

  it("explains a missing response in plain terms without blaming firmware, keeping diagnostics", async () => {
    render(<LuminaBoxMaterialPanel />);
    await screen.findByTestId("box-material-measurements");
    const lastError = "Native serial failure: handshake_timeout";
    const trace = [{ at: 100, event: "open_failed", detail: lastError }];
    act(() => useLuminaBoxBackedGradientSerialStore.setState({ issue: "no_response", lastError, trace }));
    const message = translations.lumina_box_serial_no_response.zh;
    expect(screen.getByText(message)).toBeInTheDocument();
    for (const internal of ["原生", "双向", "v3", "固件", "串口已打开"]) expect(message).not.toContain(internal);
    for (const internal of ["native", "two-way", "v3", "firmware"]) {
      expect(translations.lumina_box_serial_no_response.en.toLowerCase()).not.toContain(internal);
    }
    // Diagnostic detail is preserved alongside the plain wording.
    expect(screen.getByTestId("lumina-box-connection-diagnostics")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: translations.lumina_box_serial_diagnostics_view.zh }));
    const diagnostics = JSON.parse((screen.getByTestId("lumina-box-diagnostics-text") as HTMLTextAreaElement).value);
    expect(diagnostics).toEqual(expect.objectContaining({ issue: "no_response", lastError, trace }));
  });

  it("shows a plain connecting label while the connection is being established", async () => {
    render(<LuminaBoxMaterialPanel />);
    await screen.findByTestId("box-material-measurements");
    act(() => useLuminaBoxBackedGradientSerialStore.setState({ status: "handshaking" }));
    const label = translations.lumina_box_serial_handshaking.zh;
    expect(screen.getByText(label)).toBeInTheDocument();
    expect(label).not.toContain("串口已打开");
    expect(translations.lumina_box_serial_handshaking.en.toLowerCase()).not.toContain("port open");
  });

  it.each([null, "invalid_measurement", "storage_unavailable"] as const)(
    "keeps connection diagnostics hidden without a connection error: %s", async (issue) => {
      useLuminaBoxBackedGradientSerialStore.setState({ issue });
      render(<LuminaBoxMaterialPanel />);
      await screen.findByTestId("box-material-measurements");
      expect(screen.queryByTestId("lumina-box-connection-diagnostics")).not.toBeInTheDocument();
    },
  );

  it("does not flash a failed-save alert while a manual reading is being saved", async () => {
    let finish!: (response: Awaited<ReturnType<typeof captureApi.saveBackedGradientCapture>>) => void;
    vi.mocked(captureApi.saveBackedGradientCapture).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    render(<LuminaBoxMaterialPanel />);
    await screen.findByTestId("box-material-measurements");
    fireEvent.click(screen.getByRole("button", { name: "手动输入" }));
    ["20", "10", "3"].forEach((value, index) => fireEvent.change(screen.getByLabelText(["X", "Y", "Z"][index]), { target: { value } }));
    fireEvent.click(screen.getByRole("button", { name: "保存读数" }));
    expect(screen.queryByText("读数尚未保存成功，请重试。")).not.toBeInTheDocument();
    const request = vi.mocked(captureApi.saveBackedGradientCapture).mock.calls[0][1];
    await act(async () => { finish(appendGradientCapture(dataset, request)); });
    expect(screen.queryByText("读数尚未保存成功，请重试。")).not.toBeInTheDocument();
  });

  it("blocks discarding an in-flight save and still permits retrying the original failed reading", async () => {
    let rejectSave!: (reason: Error) => void;
    vi.mocked(captureApi.saveBackedGradientCapture).mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectSave = reject; }));
    render(<LuminaBoxMaterialPanel />);
    await screen.findByTestId("box-material-measurements");
    fireEvent.click(screen.getByRole("button", { name: "手动输入" }));
    ["20", "10", "3"].forEach((value, index) => fireEvent.change(screen.getByLabelText(["X", "Y", "Z"][index]), { target: { value } }));
    fireEvent.click(screen.getByRole("button", { name: "保存读数" }));
    const originalScope = useLuminaBoxBackedGradientSerialStore.getState().captureId;
    const originalRequest = vi.mocked(captureApi.saveBackedGradientCapture).mock.calls[0][1];
    expect(screen.getByText(translations.lumina_box_material_saving.zh)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "放弃待读数…" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "确认放弃待读数" })).not.toBeInTheDocument();
    expect(useLuminaBoxBackedGradientSerialStore.getState().captureId).toBe(originalScope);
    await act(async () => { rejectSave(new Error("offline")); });
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(JSON.parse(localStorage.getItem(BACKED_GRADIENT_DRAFT_KEY)!).manualXYZ).toEqual(["", "", ""]));
    expect(captureApi.saveBackedGradientCapture).toHaveBeenCalledTimes(2);
    expect(captureApi.saveBackedGradientCapture).toHaveBeenLastCalledWith(dataset.dataset_id, originalRequest);
    expect(useLuminaBoxBackedGradientSerialStore.getState().captureId).toBe(originalScope);
    expect(screen.getByLabelText("X")).toHaveValue(null);
  });

  it("recovers from a rejected device reading after confirmation without ACKing it or deleting saved samples", async () => {
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    const commands: Record<string, unknown>[] = [];
    const port = {
      readable: new ReadableStream<Uint8Array>({ start(controller) { stream = controller; } }),
      writable: new WritableStream<Uint8Array>({ write(bytes) { commands.push(JSON.parse(new TextDecoder().decode(bytes))); } }),
      open: vi.fn(async () => undefined), close: vi.fn(async () => undefined),
    };
    const transport = createLuminaBoxSerialStore(() => ({ requestPort: async () => port }), { storageNamespace: "public-rejection-recovery" });
    useLuminaBoxBackedGradientSerialStore.setState(transport.getState());
    const unsubscribe = transport.subscribe((state) => useLuminaBoxBackedGradientSerialStore.setState(state));
    const send = (frame: unknown) => stream.enqueue(new TextEncoder().encode(`${JSON.stringify(frame)}\n`));
    const pong = (pendingCount: number) => send({ protocol: "lumina-box", version: 3, type: "pong",
      capture_id: transport.getState().captureId, boot_id: "fixture-device-boot", pending_count: pendingCount, dropped_count: 0 });
    const rejected = wire.trim().split(/\r?\n/).map(parseLuminaBoxFrame)
      .find((frame) => frame.kind === "delivery" && frame.measurement.mode === "transmit");
    if (rejected?.kind !== "delivery") throw new Error("Missing transmit firmware fixture");
    const savedCaptures = structuredClone(dataset.captures);
    const view = render(<LuminaBoxMaterialPanel />);
    try {
      await screen.findByTestId("box-material-measurements");
      fireEvent.click(screen.getByRole("button", { name: "连接 Lumina Box" }));
      await waitFor(() => expect(transport.getState().status).toBe("handshaking"));
      await act(async () => { pong(0); });
      const originalScope = transport.getState().captureId;
      await act(async () => {
        send({ protocol: "lumina-box", version: 3, type: "delivery", capture_id: originalScope, measurement: rejected.measurement });
      });
      await waitFor(() => expect(commands.some((command) => command.type === "reject")).toBe(true));
      await act(async () => { pong(1); });
      expect(screen.getByRole("button", { name: "黑底 0.08 mm" })).toBeDisabled();
      fireEvent.click(screen.getByRole("button", { name: "放弃待读数…" }));
      expect(transport.getState().captureId).toBe(originalScope);
      fireEvent.click(screen.getByRole("button", { name: "确认放弃待读数" }));
      expect(transport.getState().captureId).not.toBe(originalScope);
      await waitFor(() => expect(commands.some((command) => command.type === "hello" && command.capture_id === transport.getState().captureId)).toBe(true));
      await act(async () => { pong(0); });
      expect(screen.getByRole("button", { name: "黑底 0.08 mm" })).not.toBeDisabled();
      expect(screen.getByTestId("lumina-box-progress-bar")).toHaveTextContent("14 / 14");
      expect(dataset.captures).toEqual(savedCaptures);
      expect(captureApi.saveBackedGradientCapture).not.toHaveBeenCalled();
      expect(commands.some((command) => command.type === "ack")).toBe(false);
      fireEvent.click(screen.getByRole("button", { name: "黑底 0.08 mm" }));
      expect(screen.getByTestId("box-material-current-sample")).toHaveTextContent("黑底 · 0.08 mm");
    } finally {
      view.unmount();
      await transport.getState().disconnect();
      unsubscribe();
    }
  });

  it("resumes a run after its backing parameters advance to a newer version", async () => {
    dataset.workflow = { kind: "material", material_symbol: "R", reference_id: "reference-1", backing_id: "backing-a" };
    vi.mocked(materialApi.listLuminaBoxBackingReferences).mockResolvedValue([{ ...reference, reference_id: "reference-2", backing_id: "backing-a", version: 2 }]);
    vi.mocked(materialApi.listLuminaBoxMaterialFits).mockResolvedValue([{ ...gradientRun, dataset_id: dataset.dataset_id, dataset_revision: dataset.revision,
      fit_mode: "material", material_symbol: "R", reference_id: "reference-1", capture_reference_id: "reference-1",
      fitted_reference_id: "reference-2", backing_id: "backing-a" }]);
    render(<LuminaBoxMaterialPanel />);
    await screen.findByRole("button", { name: "保存高精度耗材档案" });
    expect(screen.getByRole("button", { name: "重新计算耗材数据" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "保存通用耗材档案" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "同时保存两种档案" })).toBeInTheDocument();
  });

  it("keeps the generated material available when completing it publishes a new backing version", async () => {
    dataset.workflow = { kind: "material", material_symbol: "R", reference_id: "reference-1", backing_id: "backing-a" };
    vi.mocked(materialApi.listLuminaBoxBackingReferences)
      .mockResolvedValueOnce([{ ...reference, backing_id: "backing-a", version: 1 }])
      .mockResolvedValue([{ ...reference, reference_id: "reference-2", backing_id: "backing-a", version: 2 }]);
    vi.mocked(materialApi.startLuminaBoxMaterialFit).mockResolvedValue({ ...gradientRun,
      dataset_id: dataset.dataset_id, dataset_revision: dataset.revision, fit_mode: "material", material_symbol: "R",
      reference_id: "reference-1", capture_reference_id: "reference-1", fitted_reference_id: "reference-2", backing_id: "backing-a",
    });
    render(<LuminaBoxMaterialPanel />);
    await waitFor(() => expect(screen.getByRole("button", { name: "计算耗材数据" })).not.toBeDisabled());
    fireEvent.click(screen.getByRole("button", { name: "计算耗材数据" }));
    await screen.findByRole("button", { name: "保存高精度耗材档案" });
    await waitFor(() => expect(materialApi.listLuminaBoxBackingReferences).toHaveBeenCalledTimes(2));
    expect(materialApi.startLuminaBoxMaterialFit).toHaveBeenCalledWith(dataset.dataset_id, false, "R", "reference-1");
    expect(materialApi.listLuminaBoxMaterialFits).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "保存高精度耗材档案" }));
    await screen.findByText(translations.lumina_box_material_saved.zh);
  });

  it("does not replace a newly generated result with a late historical-fit response", async () => {
    let finishListing!: (runs: materialApi.LuminaBoxMaterialFitRun[]) => void;
    vi.mocked(materialApi.listLuminaBoxMaterialFits).mockImplementationOnce(() => new Promise((resolve) => { finishListing = resolve; }));
    render(<LuminaBoxMaterialPanel />);
    await waitFor(() => expect(screen.getByRole("button", { name: "计算耗材数据" })).not.toBeDisabled());
    fireEvent.click(screen.getByRole("button", { name: "计算耗材数据" }));
    await screen.findByRole("button", { name: "保存高精度耗材档案" });
    await act(async () => { finishListing([]); });
    expect(screen.getByRole("button", { name: "保存高精度耗材档案" })).toBeInTheDocument();
  });

  it("preserves the saved archive identity when measuring it again", async () => {
    useLuminaBoxMaterialNavigation.setState({ captureRequest: { datasetId: dataset.dataset_id, materialSymbol: "R",
      archive: { name: "PETG红色", brand: "KYNIX", material_type: "PETG", directoryName: "renamed-existing" } } });
    render(<LuminaBoxMaterialPanel />);
    await waitFor(() => expect(screen.getByRole("button", { name: "计算耗材数据" })).not.toBeDisabled());
    fireEvent.click(screen.getByRole("button", { name: "计算耗材数据" }));
    fireEvent.click(await screen.findByRole("button", { name: "保存高精度耗材档案" }));
    await waitFor(() => expect(materialApi.saveLuminaBoxMaterialArchive).toHaveBeenCalledWith(gradientRun.fit_id,
      expect.objectContaining({ name: "PETG红色", brand: "KYNIX", material_type: "PETG" })));
  });

  it("creates a single named filament without asking for other colors", async () => {
    useLuminaBoxMaterialNavigation.setState({ captureRequest: null });
    vi.mocked(captureApi.listBackedGradientDatasets).mockResolvedValue([]);
    vi.mocked(materialApi.createLuminaBoxMaterialDataset).mockResolvedValue({ ...dataset, dataset_id: "new-arbitrary-color",
      name: "Orange PETG", materials: { material: "Orange PETG" }, captures: [], selected_capture_ids: {},
      workflow: { kind: "material", material_symbol: "material", reference_id: reference.reference_id } });
    render(<LuminaBoxMaterialPanel />);
    await screen.findByTestId("box-material-create-form");
    fireEvent.change(screen.getByLabelText("耗材名称"), { target: { value: "Orange PETG" } });
    expect(screen.queryByRole("combobox", { name: "颜色" })).not.toBeInTheDocument();
    // A blank new material never auto-selects the first ready backings.
    expect(screen.getByRole("combobox", { name: "白色背板" })).toHaveTextContent(translations.lumina_box_backing_select.zh);
    expect(screen.getByRole("combobox", { name: "黑色背板" })).toHaveTextContent(translations.lumina_box_backing_select.zh);
    expect(screen.getByRole("button", { name: "开始采集" })).toBeDisabled();
    fireEvent.click(screen.getByRole("combobox", { name: "白色背板" }));
    fireEvent.click(screen.getByRole("option", { name: "KYNIX PETG White" }));
    expect(screen.getByRole("button", { name: "开始采集" })).toBeDisabled();
    fireEvent.click(screen.getByRole("combobox", { name: "黑色背板" }));
    fireEvent.click(screen.getByRole("option", { name: "KYNIX PETG Black" }));
    expect(screen.getByRole("combobox", { name: "白色背板" })).toHaveTextContent("KYNIX PETG White");
    expect(screen.getByRole("combobox", { name: "黑色背板" })).toHaveTextContent("KYNIX PETG Black");
    expect(screen.getByRole("button", { name: "开始采集" })).not.toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "开始采集" }));
    await screen.findByTestId("box-material-measurements");
    expect(materialApi.createLuminaBoxMaterialDataset).toHaveBeenCalledWith({ name: "Orange PETG", brand: "", material_type: "", white_backing_id: whiteBacking.material_id, black_backing_id: blackBacking.material_id });
    expect(screen.getByTestId("box-material-cell-material:W:0.08")).toBeInTheDocument();
    expect(screen.queryByLabelText("白色背板耗材名称")).not.toBeInTheDocument();
  });

  it("shows the custom material-type input aligned with the material dropdown and submits the typed type", async () => {
    useLuminaBoxMaterialNavigation.setState({ captureRequest: null });
    vi.mocked(captureApi.listBackedGradientDatasets).mockResolvedValue([]);
    vi.mocked(materialApi.createLuminaBoxMaterialDataset).mockResolvedValue({ ...dataset, dataset_id: "new-custom-type",
      name: "PC-X Sample", materials: { material: "PC-X Sample" }, captures: [], selected_capture_ids: {},
      workflow: { kind: "material", material_symbol: "material", reference_id: reference.reference_id } });
    render(<LuminaBoxMaterialPanel />);
    await screen.findByTestId("box-material-create-form");
    const materialType = screen.getByRole("combobox", { name: "材质" });
    expect(screen.queryByLabelText("自定义材质")).not.toBeInTheDocument();
    fireEvent.click(materialType);
    fireEvent.click(screen.getByRole("option", { name: "自定义" }));
    const customInput = screen.getByLabelText("自定义材质");
    expect(customInput).toHaveAttribute("placeholder", translations.lumina_box_material_type_custom_placeholder.zh);
    // The custom input reuses the dropdown trigger's field shell exactly:
    // same height, radius, background, hover/focus treatment and text line.
    for (const token of ["min-h-11", "rounded-[10px]", "bg-[var(--surface-well)]", "px-3.5", "py-2",
      "border-transparent", "text-sm", "focus:border-blue-400", "focus:ring-2", "disabled:opacity-45"]) {
      expect(materialType.className).toContain(token);
      expect(customInput.className).toContain(token);
    }
    // leading-6 is the dropdown text span's line height; the input carries
    // the same line height directly so its text centres identically.
    expect(customInput.className).toContain("leading-6");
    expect(customInput.className).not.toContain("surface-panel-strong");
    expect(customInput.className).not.toContain("focus:ring-4");
    // Same label treatment as the dropdown field above it.
    const customLabel = customInput.closest("label");
    expect(customLabel?.className).toContain("flex");
    expect(customLabel?.className).toContain("gap-1.5");
    expect(customLabel?.className).toContain("text-slate-700");
    expect(customLabel?.className).toContain("dark:text-slate-200");
    // Switching back to a preset hides the custom input again.
    fireEvent.click(materialType);
    fireEvent.click(screen.getByRole("option", { name: "PLA" }));
    expect(screen.queryByLabelText("自定义材质")).not.toBeInTheDocument();
    fireEvent.click(materialType);
    fireEvent.click(screen.getByRole("option", { name: "自定义" }));
    fireEvent.change(screen.getByLabelText("自定义材质"), { target: { value: "PC-X" } });
    fireEvent.change(screen.getByLabelText("耗材名称"), { target: { value: "PC-X Sample" } });
    chooseBackings();
    fireEvent.click(screen.getByRole("button", { name: "开始采集" }));
    await screen.findByTestId("box-material-measurements");
    expect(materialApi.createLuminaBoxMaterialDataset).toHaveBeenCalledWith({ name: "PC-X Sample", brand: "", material_type: "PC-X",
      white_backing_id: whiteBacking.material_id, black_backing_id: blackBacking.material_id });
  });

  it("leaves both backings empty on a blank new-material form despite ready backings and a saved draft, until the user chooses both", async () => {
    useLuminaBoxMaterialNavigation.setState({ captureRequest: null });
    vi.mocked(captureApi.listBackedGradientDatasets).mockResolvedValue([]);
    vi.mocked(materialApi.createLuminaBoxMaterialDataset).mockResolvedValue(dataset);
    localStorage.setItem(BACKED_GRADIENT_DRAFT_KEY, JSON.stringify({ datasetId: dataset.dataset_id,
      target: { material_symbol: "R", backing: "W", sample_role: "coated" }, manualThickness: "0.08",
      manualXYZ: ["", "", ""], sampleName: "", notes: "" }));
    render(<LuminaBoxWorkspace />);
    fireEvent.click(screen.getByTestId("lumina-box-home-material"));
    await screen.findByTestId("box-material-create-form");
    const placeholder = translations.lumina_box_backing_select.zh;
    const white = screen.getByRole("combobox", { name: "白色背板" });
    const black = screen.getByRole("combobox", { name: "黑色背板" });
    // Ready KYNIX backings exist, but neither the first ready pair nor the
    // saved draft may be selected for a blank new material.
    expect(white).toHaveTextContent(placeholder);
    expect(black).toHaveTextContent(placeholder);
    expect(white).not.toHaveTextContent("KYNIX PETG White");
    expect(black).not.toHaveTextContent("KYNIX PETG Black");
    fireEvent.change(screen.getByLabelText("耗材名称"), { target: { value: "Blank Backings" } });
    expect(screen.getByRole("button", { name: "开始采集" })).toBeDisabled();
    fireEvent.click(white);
    fireEvent.click(screen.getByRole("option", { name: "KYNIX PETG White" }));
    expect(screen.getByRole("button", { name: "开始采集" })).toBeDisabled();
    fireEvent.click(black);
    fireEvent.click(screen.getByRole("option", { name: "KYNIX PETG Black" }));
    expect(screen.getByRole("button", { name: "开始采集" })).not.toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "开始采集" }));
    await screen.findByTestId("box-material-measurements");
    expect(materialApi.createLuminaBoxMaterialDataset).toHaveBeenCalledWith(expect.objectContaining({
      name: "Blank Backings", white_backing_id: whiteBacking.material_id, black_backing_id: blackBacking.material_id }));

    // Starting another new material clears the selections again.
    fireEvent.click(screen.getByTestId("lumina-box-back-home"));
    fireEvent.click(await screen.findByTestId("lumina-box-home-material"));
    const form = await screen.findByTestId("box-material-create-form");
    await waitFor(() => expect(form).toBeVisible());
    expect(within(form).getByLabelText("耗材名称")).toHaveValue("");
    expect(within(form).getByRole("combobox", { name: "白色背板" })).toHaveTextContent(placeholder);
    expect(within(form).getByRole("combobox", { name: "黑色背板" })).toHaveTextContent(placeholder);
    fireEvent.change(within(form).getByLabelText("耗材名称"), { target: { value: "Second Blank" } });
    expect(within(form).getByRole("button", { name: "开始采集" })).toBeDisabled();
  });

  it("offers separate backing capture at the same level as new and remeasure", async () => {
    useLuminaBoxMaterialNavigation.setState({ captureRequest: null });
    vi.mocked(captureApi.listBackedGradientDatasets).mockResolvedValue([]);
    vi.mocked(materialApi.listLuminaBoxBackingReferences).mockResolvedValue([]);
    vi.mocked(materialApi.listLuminaBoxBackingMaterials).mockResolvedValue([]);
    render(<LuminaBoxMaterialPanel />);
    await screen.findByText(/新建耗材档案前/);
    expect(screen.getAllByLabelText("耗材名称")).toHaveLength(2);
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
    expect(screen.queryByRole("combobox", { name: "颜色" })).not.toBeInTheDocument();
    expect(screen.queryByTestId("box-material-create-form")).not.toBeInTheDocument();
  });

  it("keeps unfinished backing materials out of ordinary material choices", async () => {
    useLuminaBoxMaterialNavigation.setState({ captureRequest: null });
    vi.mocked(materialApi.listLuminaBoxBackingMaterials).mockResolvedValue([
      whiteBacking, blackBacking, { ...whiteBacking, material_id: "draft-white", name: "Unmeasured white", status: "draft" },
      { ...blackBacking, material_id: "measured-black", name: "Awaiting black", status: "measured" },
    ]);
    render(<LuminaBoxMaterialPanel />);
    await waitFor(() => expect(screen.getByRole("combobox", { name: "白色背板" })).not.toBeDisabled());
    fireEvent.click(screen.getByRole("combobox", { name: "白色背板" }));
    expect(screen.queryByRole("option", { name: "Unmeasured white" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("option", { name: "KYNIX PETG White" }));
    fireEvent.click(screen.getByRole("combobox", { name: "黑色背板" }));
    expect(screen.queryByRole("option", { name: "Awaiting black" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("option", { name: "KYNIX PETG Black" }));
    expect(screen.queryByText("Unmeasured white")).not.toBeInTheDocument();
    expect(screen.queryByText("Awaiting black")).not.toBeInTheDocument();
  });

  it("opens a black material from the library in its dedicated eight-reading workflow", async () => {
    dataset = { ...gradientDataset("black-active"), name: "KYNIX PETG Black", workflow: { kind: "backing_material", material_symbol: "K",
      backing_material_id: blackBacking.material_id, opposite_material_id: whiteBacking.material_id } };
    useLuminaBoxMaterialNavigation.setState({ captureRequest: { datasetId: dataset.dataset_id, materialSymbol: "K" } });
    render(<LuminaBoxMaterialPanel />);
    await screen.findByTestId("box-material-measurements");
    expect(captureApi.loadBackedGradientDataset).toHaveBeenCalledWith("black-active");
    expect(screen.getByTestId("lumina-box-progress-bar")).toHaveTextContent("0 / 8");
    expect(screen.getByTestId("box-material-cell-K:W:0.08")).toBeInTheDocument();
    expect(screen.getByTestId("box-material-cell-bare:K")).toBeInTheDocument();
    expect(screen.queryByTestId("box-material-cell-bare:W")).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "采集背板" })).toBeInTheDocument();
    expect(screen.queryByTestId("lumina-box-capture-steps")).not.toBeInTheDocument();
    const toolbar = within(screen.getByTestId("box-material-toolbar"));
    expect(toolbar.getByRole("button", { name: "新建背板档案" })).not.toBeDisabled();
    expect(toolbar.queryByRole("button", { name: "新建耗材档案" })).not.toBeInTheDocument();
  });

  it("creates a subsequent white material against an existing black profile without another creation form", async () => {
    useLuminaBoxMaterialNavigation.setState({ captureRequest: null, creationKind: "backing" });
    vi.mocked(materialApi.createLuminaBoxBackingMaterialDataset).mockResolvedValue(separateWhiteBacking());
    render(<LuminaBoxMaterialPanel />);
    await screen.findByTestId("box-backing-create-form");
    fireEvent.change(screen.getByLabelText("耗材名称"), { target: { value: "Ivory" } });
    fireEvent.click(screen.getByRole("combobox", { name: "制作样片使用的黑色耗材" }));
    expect(screen.queryByRole("option", { name: "使用新的底材" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("option", { name: "KYNIX PETG Black" }));
    fireEvent.click(screen.getByRole("button", { name: "开始采集" }));
    await screen.findByTestId("box-material-measurements");
    expect(materialApi.createLuminaBoxBackingMaterialDataset).toHaveBeenCalledWith({ name: "Ivory", brand: "", material_type: "", role: "W", opposite_material_id: blackBacking.material_id });
  });

  it("creates a new pair despite existing profiles and preserves entries when switching creation mode", async () => {
    useLuminaBoxMaterialNavigation.setState({ captureRequest: null, creationKind: "backing" });
    vi.mocked(materialApi.createLuminaBoxBlackWhitePair).mockResolvedValue(separateWhiteBacking());
    render(<LuminaBoxMaterialPanel />);
    await screen.findByTestId("box-backing-create-form");
    fireEvent.click(screen.getByRole("combobox", { name: "创建方式" }));
    fireEvent.click(screen.getByRole("option", { name: translations.lumina_box_bw_create_pair.zh }));
    expect(screen.queryByRole("combobox", { name: "制作样片使用的黑色耗材" })).not.toBeInTheDocument();
    const white = within(screen.getByRole("group", { name: "白色耗材" }));
    fireEvent.change(white.getByLabelText("耗材名称"), { target: { value: "New White" } });
    expect(screen.getByRole("button", { name: "开始采集白色耗材" })).toBeDisabled();
    fireEvent.change(within(screen.getByRole("group", { name: "黑色耗材" })).getByLabelText("耗材名称"), { target: { value: "New Black" } });
    fireEvent.click(screen.getByRole("combobox", { name: "创建方式" }));
    fireEvent.click(screen.getByRole("option", { name: translations.lumina_box_bw_create_single.zh }));
    expect(screen.getByLabelText("耗材名称")).toHaveValue("New White");
    fireEvent.click(screen.getByRole("combobox", { name: "制作样片使用的黑色耗材" }));
    fireEvent.click(screen.getByRole("option", { name: "KYNIX PETG Black" }));
    fireEvent.click(screen.getByRole("combobox", { name: "创建方式" }));
    fireEvent.click(screen.getByRole("option", { name: translations.lumina_box_bw_create_pair.zh }));
    expect(within(screen.getByRole("group", { name: "黑色耗材" })).getByLabelText("耗材名称")).toHaveValue("New Black");
    fireEvent.click(screen.getByRole("button", { name: "开始采集白色耗材" }));
    await screen.findByTestId("box-material-measurements");
    expect(materialApi.createLuminaBoxBlackWhitePair).toHaveBeenCalledWith({
      white: { name: "New White", brand: "", material_type: "" }, black: { name: "New Black", brand: "", material_type: "" },
    });
    expect(materialApi.createLuminaBoxBackingMaterialDataset).not.toHaveBeenCalled();
  });

  it("shows the brand captured for each backing, even with different brands and a renamed library entry", async () => {
    dataset.workflow = { kind: "material", material_symbol: "R", reference_id: reference.reference_id,
      backing_reference: { ...reference, brand: "Legacy" },
      backing_materials: {
        W: { ...whiteBacking, name: "PLA白色", brand: "Aster" },
        K: { ...blackBacking, name: "Birch PLA黑色", brand: "Birch" },
      } };
    vi.mocked(materialApi.listLuminaBoxBackingMaterials).mockResolvedValue([{ ...whiteBacking, brand: "Updated" }, blackBacking]);
    render(<LuminaBoxMaterialPanel />);
    expect(await screen.findByTestId("box-material-backing-W")).toHaveTextContent("Aster PLA白色");
    expect(screen.getByTestId("box-material-backing-K")).toHaveTextContent("Birch PLA黑色");
    expect(screen.getByTestId("box-material-bound-backings")).not.toHaveTextContent(/Birch Birch|Legacy|Updated/);
    await waitFor(() => expect(within(screen.getByTestId("box-material-capture")).getByText(/测量时请将外观面朝上/)).toBeVisible());
    expect(screen.queryByText(/贴热床/)).not.toBeInTheDocument();
  });

  it("uses the shared brand of a legacy pair and never borrows a brand from a same-name material", async () => {
    vi.mocked(materialApi.listLuminaBoxBackingReferences).mockResolvedValue([{ ...reference, brand: "Shared" }]);
    const view = render(<LuminaBoxMaterialPanel />);
    expect(await screen.findByTestId("box-material-backing-W")).toHaveTextContent("Shared KYNIX PETG White");
    expect(screen.getByTestId("box-material-backing-K")).toHaveTextContent("Shared KYNIX PETG Black");
    view.unmount();
    useLuminaBoxMaterialNavigation.setState({ captureRequest: { datasetId: dataset.dataset_id, materialSymbol: "R" } });
    dataset.workflow = { kind: "material", material_symbol: "R", reference_id: reference.reference_id,
      backing_materials: { W: whiteBacking, K: blackBacking } };
    vi.mocked(materialApi.listLuminaBoxBackingMaterials).mockResolvedValue([
      { ...whiteBacking, material_id: "different", brand: "Unrelated" }, { ...blackBacking, brand: "KYNIX" },
    ]);
    render(<LuminaBoxMaterialPanel />);
    expect(await screen.findByTestId("box-material-backing-W")).toHaveTextContent("品牌未记录");
    expect(screen.getByTestId("box-material-bound-backings")).not.toHaveTextContent(/Shared|Unrelated|KYNIX KYNIX/);
  });

  it("prefills the bound backings when reconfiguring a saved material, and permits cross-brand combinations", async () => {
    const alternative = { ...reference, reference_id: "reference-2", source_dataset_id: "other-backings", name: "Other PETG",
      white_name: "Brand B White", black_name: "Brand C Black" };
    vi.mocked(materialApi.listLuminaBoxBackingReferences).mockResolvedValue([reference, alternative]);
    const otherWhite = { ...whiteBacking, material_id: "white-2", name: "Brand B White" };
    const otherBlack = { ...blackBacking, material_id: "black-2", name: "Brand C Black" };
    vi.mocked(materialApi.listLuminaBoxBackingMaterials).mockResolvedValue([whiteBacking, blackBacking, otherWhite, otherBlack]);
    vi.mocked(materialApi.createLuminaBoxMaterialDataset).mockResolvedValue({ ...dataset, dataset_id: "new-orange",
      name: "Orange", workflow: { kind: "material", material_symbol: "material", reference_id: alternative.reference_id,
        backing_materials: { W: whiteBacking, K: otherBlack } } });
    render(<LuminaBoxMaterialPanel />);
    await screen.findByTestId("box-material-measurements");
    expect(screen.getByTestId("box-material-bound-backings")).toHaveTextContent("KYNIX PETG White");
    expect(screen.getByTestId("box-material-bound-backings")).not.toHaveTextContent("Brand B White");
    fireEvent.click(screen.getByRole("button", { name: translations.lumina_box_reconfigure_backing.zh }));
    fireEvent.change(screen.getByLabelText("耗材名称"), { target: { value: "Orange" } });
    expect(screen.getByRole("combobox", { name: "白色背板" })).toHaveTextContent("KYNIX PETG White");
    expect(screen.getByRole("combobox", { name: "黑色背板" })).toHaveTextContent("KYNIX PETG Black");
    fireEvent.click(screen.getByRole("combobox", { name: "黑色背板" }));
    fireEvent.click(screen.getByRole("option", { name: "Brand C Black" }));
    expect(screen.getByRole("button", { name: "开始采集" })).not.toBeDisabled();
    expect(screen.getByTestId("lumina-box-capture-step-1")).toHaveAttribute("data-state", "current");
    fireEvent.click(screen.getByRole("button", { name: "开始采集" }));
    await screen.findByTestId("box-material-measurements");
    expect(materialApi.createLuminaBoxMaterialDataset).toHaveBeenCalledWith(expect.objectContaining({ name: "Orange", white_backing_id: "white-1", black_backing_id: "black-2" }));
    expect(screen.getByTestId("box-material-bound-backings")).toHaveTextContent("Brand C Black");
  });

  it("starts a separate capture when changing a saved material's backings", async () => {
    const selectedBefore = { ...dataset.selected_capture_ids };
    render(<LuminaBoxMaterialPanel />);
    await screen.findByTestId("box-material-measurements");
    // Resuming the old capture keeps its bound backings untouched.
    expect(screen.getByTestId("box-material-bound-backings")).toHaveTextContent("KYNIX PETG White");
    expect(screen.getByTestId("box-material-bound-backings")).toHaveTextContent("KYNIX PETG Black");
    fireEvent.click(screen.getByRole("button", { name: translations.lumina_box_reconfigure_backing.zh }));
    expect(screen.getByLabelText("耗材名称")).toHaveValue("PETG Red");
    expect(screen.getByRole("combobox", { name: "白色背板" })).toHaveTextContent("KYNIX PETG White");
    expect(screen.getByRole("combobox", { name: "黑色背板" })).toHaveTextContent("KYNIX PETG Black");
    expect(screen.getByRole("button", { name: "开始采集" })).not.toBeDisabled();
    expect(dataset.selected_capture_ids).toEqual(selectedBefore);
    expect(materialApi.createLuminaBoxMaterialDataset).not.toHaveBeenCalled();
  });

  it("keeps explicit independent choices when a backing's fitted version changes", async () => {
    const original = { ...reference, backing_id: "backing-a", version: 1 };
    const updated = { ...original, reference_id: "reference-2", version: 2 };
    const unrelated = { ...reference, reference_id: "other-reference", backing_id: "backing-b", source_dataset_id: "other-backings",
      white_name: "Unrelated White", black_name: "Unrelated Black" };
    dataset.workflow = { kind: "material", material_symbol: "R", reference_id: reference.reference_id, backing_id: "backing-a" };
    let finishRefresh!: (items: materialApi.LuminaBoxBackingMaterial[]) => void;
    vi.mocked(materialApi.listLuminaBoxBackingReferences).mockResolvedValue([original, unrelated, updated]);
    vi.mocked(materialApi.listLuminaBoxBackingMaterials).mockResolvedValueOnce([whiteBacking, blackBacking])
      .mockImplementation(() => new Promise((resolve) => { finishRefresh = resolve; }));
    vi.mocked(materialApi.listLuminaBoxMaterialFits).mockResolvedValue([{ ...gradientRun,
      dataset_id: dataset.dataset_id, dataset_revision: dataset.revision, fit_mode: "material", material_symbol: "R",
      reference_id: reference.reference_id, backing_id: "backing-a" }]);
    vi.mocked(materialApi.createLuminaBoxMaterialDataset).mockResolvedValue(dataset);
    render(<LuminaBoxMaterialPanel />);
    await screen.findByRole("button", { name: "保存高精度耗材档案" });
    await waitFor(() => expect(materialApi.listLuminaBoxBackingReferences).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByRole("button", { name: translations.lumina_box_reconfigure_backing.zh }));
    await act(async () => { finishRefresh([whiteBacking, blackBacking]); });
    fireEvent.change(screen.getByLabelText("耗材名称"), { target: { value: "Purple" } });
    chooseBackings();
    expect(screen.getByRole("combobox", { name: "白色背板" })).toHaveTextContent("KYNIX PETG White");
    expect(screen.getByRole("combobox", { name: "黑色背板" })).toHaveTextContent("KYNIX PETG Black");
    fireEvent.click(screen.getByRole("button", { name: "开始采集" }));
    await waitFor(() => expect(materialApi.createLuminaBoxMaterialDataset).toHaveBeenCalledWith(expect.objectContaining({ white_backing_id: "white-1", black_backing_id: "black-1" })));
  });

  it("distinguishes same-name independent backings by brand and material type", async () => {
    const first = { ...reference, brand: "Brand A", material_type: "PLA", white_name: "White", black_name: "Black" };
    const second = { ...reference, reference_id: "reference-2", brand: "Brand B", material_type: "PETG", white_name: "White", black_name: "Black" };
    vi.mocked(materialApi.listLuminaBoxBackingReferences).mockResolvedValue([first, second]);
    vi.mocked(materialApi.listLuminaBoxBackingMaterials).mockResolvedValue([
      { ...whiteBacking, name: "White", brand: "Brand A", material_type: "PLA" },
      { ...whiteBacking, material_id: "white-2", name: "White", brand: "Brand B", material_type: "PETG" }, blackBacking,
    ]);
    render(<LuminaBoxMaterialPanel />);
    await screen.findByTestId("box-material-measurements");
    fireEvent.click(screen.getByRole("button", { name: translations.lumina_box_reconfigure_backing.zh }));
    fireEvent.click(screen.getByRole("combobox", { name: "白色背板" }));
    expect(screen.getByRole("option", { name: /White.*Brand A.*PLA/ })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: /White.*Brand B.*PETG/ })).toBeInTheDocument();
  });

  it("registers the first pair together and moves explicitly from white to black capture", async () => {
    useLuminaBoxMaterialNavigation.setState({ captureRequest: null });
    vi.mocked(materialApi.listLuminaBoxBackingMaterials).mockResolvedValueOnce([]).mockResolvedValue([
      { ...whiteBacking, status: "measured", dataset_id: "white-capture" },
      { ...blackBacking, status: "draft", active_dataset_id: "black-capture" },
    ]);
    vi.mocked(materialApi.createLuminaBoxBlackWhitePair).mockImplementation(async () => { dataset = separateWhiteBacking(); return dataset; });
    vi.mocked(materialApi.startLuminaBoxMaterialFit).mockImplementation(async () => ({ ...gradientRun,
      dataset_id: dataset.dataset_id, dataset_revision: dataset.revision, fit_mode: "backing_material" }));
    vi.mocked(materialApi.loadLuminaBoxMaterialFitResult).mockImplementation(async () => ({ status: "awaiting_opposite",
      selected_record_ids: Object.values(dataset.selected_capture_ids) }));
    render(<LuminaBoxMaterialPanel />);
    const white = within(await screen.findByRole("group", { name: "白色耗材" }));
    const black = within(screen.getByRole("group", { name: "黑色耗材" }));
    fireEvent.change(white.getByLabelText("耗材名称"), { target: { value: "New White" } });
    fireEvent.change(black.getByLabelText("耗材名称"), { target: { value: "New Black" } });
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "开始采集白色耗材" }));
    await screen.findByTestId("box-material-measurements");
    expect(materialApi.createLuminaBoxBlackWhitePair).toHaveBeenCalledWith({
      white: { name: "New White", brand: "", material_type: "" }, black: { name: "New Black", brand: "", material_type: "" },
    });
    expect(screen.getByTestId("lumina-box-progress-bar")).toHaveTextContent("8 / 8");
    expect(screen.getByTestId("box-material-current-sample")).toHaveTextContent("黑底");
    fireEvent.click(screen.getByRole("button", { name: "保存当前耗材采集数据" }));
    const next = await screen.findByRole("button", { name: "继续采集黑色耗材" });
    expect(materialApi.startLuminaBoxMaterialFit).toHaveBeenCalledWith(dataset.dataset_id, "backing_material", "W", "");
    fireEvent.click(next);
    await waitFor(() => expect(captureApi.loadBackedGradientDataset).toHaveBeenCalledWith("black-capture"));
  });

  it("shows the first saved backing as ready once the second backing completes without rewriting its old job", async () => {
    dataset = separateWhiteBacking();
    useLuminaBoxMaterialNavigation.setState({ captureRequest: { datasetId: dataset.dataset_id, materialSymbol: "W" } });
    let finishRefresh!: (items: materialApi.LuminaBoxBackingMaterial[]) => void;
    vi.mocked(materialApi.listLuminaBoxBackingMaterials)
      .mockResolvedValueOnce([{ ...whiteBacking, dataset_id: dataset.dataset_id, dataset_revision: dataset.revision, status: "measured" }, blackBacking])
      .mockImplementation(() => new Promise((resolve) => { finishRefresh = resolve; }));
    vi.mocked(materialApi.listLuminaBoxMaterialFits).mockResolvedValue([{ ...gradientRun, dataset_id: dataset.dataset_id,
      dataset_revision: dataset.revision, fit_mode: "backing_material" }]);
    vi.mocked(materialApi.loadLuminaBoxMaterialFitResult).mockResolvedValue({ status: "awaiting_opposite",
      selected_record_ids: Object.values(dataset.selected_capture_ids) });
    render(<LuminaBoxMaterialPanel />);
    await screen.findByText(/完成“KYNIX PETG Black”的测量/);
    await waitFor(() => expect(materialApi.listLuminaBoxBackingMaterials).toHaveBeenCalledTimes(2));
    await act(async () => { finishRefresh([{ ...whiteBacking, dataset_id: dataset.dataset_id, dataset_revision: dataset.revision }, blackBacking]); });
    expect(screen.getByText(translations.lumina_box_backing_saved.zh)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "继续采集黑色耗材" })).not.toBeInTheDocument();
    expect(within(screen.getByTestId("box-material-result")).queryByRole("button", { name: "查看耗材库" })).not.toBeInTheDocument();
    expect(materialApi.startLuminaBoxMaterialFit).not.toHaveBeenCalled();
  });

  it("does not use a ready model from another capture to complete an unfinished backing", async () => {
    dataset = separateWhiteBacking();
    useLuminaBoxMaterialNavigation.setState({ captureRequest: { datasetId: dataset.dataset_id, materialSymbol: "W" } });
    vi.mocked(materialApi.listLuminaBoxBackingMaterials).mockResolvedValue([{ ...whiteBacking, dataset_id: "other-white-capture" }, blackBacking]);
    vi.mocked(materialApi.listLuminaBoxMaterialFits).mockResolvedValue([{ ...gradientRun, dataset_id: dataset.dataset_id,
      dataset_revision: dataset.revision, fit_mode: "backing_material" }]);
    vi.mocked(materialApi.loadLuminaBoxMaterialFitResult).mockResolvedValue({ status: "awaiting_opposite",
      selected_record_ids: Object.values(dataset.selected_capture_ids) });
    render(<LuminaBoxMaterialPanel />);
    await screen.findByRole("button", { name: "继续采集黑色耗材" });
    expect(screen.queryByText(translations.lumina_box_backing_saved.zh)).not.toBeInTheDocument();
  });

  it("does not call changed backing readings ready before fitting them again", async () => {
    dataset = separateWhiteBacking();
    useLuminaBoxMaterialNavigation.setState({ captureRequest: { datasetId: dataset.dataset_id, materialSymbol: "W" } });
    vi.mocked(materialApi.listLuminaBoxBackingMaterials).mockResolvedValue([{ ...whiteBacking, dataset_id: dataset.dataset_id, dataset_revision: dataset.revision }, blackBacking]);
    vi.mocked(materialApi.listLuminaBoxMaterialFits).mockResolvedValue([{ ...gradientRun, dataset_id: dataset.dataset_id,
      dataset_revision: dataset.revision - 1, fit_mode: "backing_material" }]);
    vi.mocked(materialApi.loadLuminaBoxMaterialFitResult).mockResolvedValue({ status: "awaiting_opposite", selected_record_ids: ["older-reading"] });
    render(<LuminaBoxMaterialPanel />);
    await screen.findByText(translations.lumina_box_material_updated.zh);
    expect(screen.queryByText(translations.lumina_box_backing_saved.zh)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "返回耗材信息" })).not.toBeInTheDocument();
  });

  it("opens the legacy filament requested by the material library without changing other readings", async () => {
    dataset = { ...completeGradientDataset(), name: "KYNIX",
      materials: { R: "R", Y: "Y", B: "B", W: "W", K: "K", C: "C", M: "M", G: "G" } };
    useLuminaBoxMaterialNavigation.setState({ captureRequest: { datasetId: dataset.dataset_id, materialSymbol: "B" } });
    const originalCaptures = structuredClone(dataset.captures);
    const originalSelections = { ...dataset.selected_capture_ids };
    const otherReference = { ...reference, reference_id: "another-group", source_dataset_id: "different-dataset", white_name: "Other White" };
    vi.mocked(materialApi.listLuminaBoxBackingReferences).mockResolvedValue([otherReference, reference]);
    render(<LuminaBoxMaterialPanel />);
    await screen.findByTestId("box-material-measurements");
    expect(screen.getByRole("heading", { name: "PETG蓝色" })).toBeInTheDocument();
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
    expect(screen.getByTestId("box-material-bound-backings")).toHaveTextContent("KYNIX PETG White");
    expect(screen.getByTestId("box-material-bound-backings")).not.toHaveTextContent("Other White");
    fireEvent.click(screen.getByRole("button", { name: "连接 Lumina Box" }));
    expect(screen.queryByRole("button", { name: "查看耗材库" })).not.toBeInTheDocument();
    expect(screen.getByTestId("lumina-box-progress-bar")).toHaveTextContent("14 / 14");
    expect(screen.getByTestId("box-material-cell-B:W:0.08")).toHaveTextContent("10.00");
    expect(dataset.captures).toEqual(originalCaptures);
    expect(dataset.selected_capture_ids).toEqual(originalSelections);
    expect(captureApi.saveBackedGradientCapture).not.toHaveBeenCalled();
    expect(useLuminaBoxBackedGradientSerialStore.getState().disconnect).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "手动输入" }));
    ["20", "10", "3"].forEach((value, index) => fireEvent.change(screen.getByLabelText(["X", "Y", "Z"][index]), { target: { value } }));
    fireEvent.click(screen.getByRole("button", { name: "保存读数" }));
    await waitFor(() => expect(captureApi.saveBackedGradientCapture).toHaveBeenCalledWith(dataset.dataset_id,
      expect.objectContaining({ material_symbol: "B", backing: "W", overlay_mm: .08 })));
  });

  it("has no backup, restore, import, export, or more controls in either capture or material creation", async () => {
    const { container } = render(<LuminaBoxMaterialPanel />);
    await screen.findByTestId("box-material-measurements");
    expect(screen.queryByText(/更多|备份|导入|导出/)).not.toBeInTheDocument();
    expect(container.querySelector("input[type=file]")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: translations.lumina_box_reconfigure_backing.zh }));
    expect(screen.queryByText(/更多|备份|导入|导出/)).not.toBeInTheDocument();
    expect(container.querySelector("input[type=file]")).toBeNull();
    expect(screen.getByRole("combobox", { name: "白色背板" })).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "黑色背板" })).toBeInTheDocument();
  });

  it.each(["W", "K"] as const)("measures %s on seven opposite-color samples and its own pure sample only once", async (role) => {
    dataset = { ...gradientDataset(), workflow: { kind: "backing_material", material_symbol: role,
      backing_material_id: role === "W" ? whiteBacking.material_id : blackBacking.material_id,
      opposite_material_id: role === "W" ? blackBacking.material_id : whiteBacking.material_id } };
    useLuminaBoxMaterialNavigation.setState({ captureRequest: { datasetId: dataset.dataset_id, materialSymbol: role } });
    render(<LuminaBoxMaterialPanel />);
    await screen.findByTestId("box-material-measurements");
    expect(screen.getByTestId("lumina-box-progress-bar")).toHaveTextContent("0 / 8");
    expect(screen.getAllByRole("button", { name: role === "W" ? "3.00 mm 纯白参考片" : "3.00 mm 纯黑参考片" })).toHaveLength(1);
    expect(screen.queryByRole("button", { name: role === "W" ? "3.00 mm 纯黑参考片" : "3.00 mm 纯白参考片" })).not.toBeInTheDocument();
    expect(within(screen.getByTestId("box-material-measurements")).getAllByRole("button")).toHaveLength(7);
    expect(screen.getByTestId("box-material-current-sample")).toHaveTextContent(role === "W" ? "黑底" : "白底");
  });

  it("changes backing on the same connection and keeps zero and above-100 readings", async () => {
    render(<LuminaBoxMaterialPanel />);
    await screen.findByTestId("box-material-measurements");
    fireEvent.click(screen.getByRole("button", { name: "连接 Lumina Box" }));
    expect(receiver).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "黑底 0.24 mm" }));
    fireEvent.click(screen.getByRole("button", { name: "手动输入" }));
    ["0", "103.25", "2.5"].forEach((value, index) => fireEvent.change(screen.getByLabelText(["X", "Y", "Z"][index]), { target: { value } }));
    fireEvent.click(screen.getByRole("button", { name: "保存读数" }));
    await waitFor(() => expect(captureApi.saveBackedGradientCapture).toHaveBeenCalled());
    expect(captureApi.saveBackedGradientCapture).toHaveBeenCalledWith(dataset.dataset_id, expect.objectContaining({ material_symbol: "R", backing: "K", overlay_mm: .24, reflectance_percent_xyz: [0, 103.25, 2.5] }));
    expect(useLuminaBoxBackedGradientSerialStore.getState().connect).toHaveBeenCalledOnce();
    expect(useLuminaBoxBackedGradientSerialStore.getState().disconnect).not.toHaveBeenCalled();
  });

  it("marks generated results outdated when a measurement changes", async () => {
    const run = { ...gradientRun, dataset_id: dataset.dataset_id, dataset_revision: dataset.revision - 1, fit_mode: "material" as const, material_symbol: "R" as const, reference_id: reference.reference_id };
    vi.mocked(materialApi.listLuminaBoxMaterialFits).mockResolvedValue([run]);
    vi.mocked(materialApi.loadLuminaBoxMaterialFitResult).mockResolvedValue({ status: "complete", selected_record_ids: ["older-reading"] });
    render(<LuminaBoxMaterialPanel />);
    await screen.findByText(translations.lumina_box_material_updated.zh);
    expect(screen.queryByRole("button", { name: "保存高精度耗材档案" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "保存通用耗材档案" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "同时保存两种档案" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "重新计算耗材数据" })).toBeInTheDocument();
  });

  it("keeps a material result usable when only another material's readings changed", async () => {
    dataset = completeGradientDataset();
    const ownIds = dataset.captures.filter((record) => record.material_symbol === "R" && record.sample_role === "coated").map((record) => record.record_id);
    vi.mocked(materialApi.listLuminaBoxMaterialFits).mockResolvedValue([{ ...gradientRun, dataset_id: dataset.dataset_id, dataset_revision: dataset.revision - 1,
      fit_mode: "material", material_symbol: "R", reference_id: reference.reference_id }]);
    vi.mocked(materialApi.loadLuminaBoxMaterialFitResult).mockResolvedValue({ status: "complete", selected_record_ids: ownIds });
    render(<LuminaBoxMaterialPanel />);
    await screen.findByRole("button", { name: "保存高精度耗材档案" });
    expect(screen.getByRole("button", { name: "保存通用耗材档案" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "同时保存两种档案" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "重新计算耗材数据" })).toBeInTheDocument();
    expect(screen.queryByText(translations.lumina_box_material_updated.zh)).not.toBeInTheDocument();
  });

  it.each([true, false])("updates an existing profile only after confirmation: %s", async (confirmed) => {
    vi.spyOn(window, "confirm").mockReturnValue(confirmed);
    vi.mocked(materialApi.saveLuminaBoxMaterialArchive).mockRejectedValueOnce({ response: { status: 409 } });
    vi.mocked(materialApi.listLuminaBoxMaterialFits).mockResolvedValue([{ ...gradientRun,
      dataset_id: dataset.dataset_id, dataset_revision: dataset.revision, fit_mode: "material",
      material_symbol: "R", reference_id: reference.reference_id }]);
    render(<LuminaBoxMaterialPanel />);
    await screen.findByRole("button", { name: "保存高精度耗材档案" });
    expect(materialApi.loadLuminaBoxMaterialFitResult).toHaveBeenCalledWith(gradientRun.fit_id);
    fireEvent.click(within(screen.getByTestId("box-material-result")).getByRole("button", { name: "保存高精度耗材档案" }));
    await waitFor(() => expect(window.confirm).toHaveBeenCalledOnce());
    if (confirmed) {
      await screen.findByText(translations.lumina_box_material_saved.zh);
      expect(materialApi.saveLuminaBoxMaterialArchive).toHaveBeenLastCalledWith(gradientRun.fit_id, expect.objectContaining({ overwrite: true }));
    } else expect(materialApi.saveLuminaBoxMaterialArchive).toHaveBeenCalledOnce();
  });

  it("shows only a single first-time guide in material mode and hides it in backing mode", async () => {
    useLuminaBoxMaterialNavigation.setState({ captureRequest: null });
    vi.mocked(captureApi.listBackedGradientDatasets).mockResolvedValue([]);
    vi.mocked(materialApi.listLuminaBoxBackingReferences).mockResolvedValue([]);
    vi.mocked(materialApi.listLuminaBoxBackingMaterials).mockResolvedValue([]);
    render(<LuminaBoxMaterialPanel />);
    const guide = await screen.findByTestId("lumina-box-first-time-guide");
    expect(guide).toBeInTheDocument();
    expect(within(guide).queryByRole("button")).not.toBeInTheDocument();
    expect(screen.queryByText(translations.lumina_box_backing_missing.zh)).not.toBeInTheDocument();
    expect(screen.getByTestId("box-backing-create-form")).toBeInTheDocument();
    const toolbar = within(screen.getByTestId("box-material-toolbar"));
    expect(toolbar.queryByRole("button", { name: "新建耗材档案" })).not.toBeInTheDocument();
    expect(toolbar.queryByRole("button", { name: "新建背板档案" })).not.toBeInTheDocument();
  });

  it("locks leaving the capture for settings while manual input is unsaved, then allows it after cancelling entry", async () => {
    render(<LuminaBoxMaterialPanel />);
    await screen.findByTestId("box-material-measurements");
    const reconfigure = screen.getByRole("button", { name: translations.lumina_box_reconfigure_backing.zh });
    expect(reconfigure).not.toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: "手动输入" }));
    fireEvent.change(screen.getByLabelText("X"), { target: { value: "12" } });
    expect(reconfigure).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: translations.lumina_box_material_cancel_entry.zh }));
    expect(reconfigure).not.toBeDisabled();
    fireEvent.click(reconfigure);
    expect(await screen.findByTestId("box-material-create-form")).toBeInTheDocument();
  });

  it("does not carry the last-used backings into the next blank new-material form", async () => {
    const otherWhite = { ...whiteBacking, material_id: "white-2", name: "Brand B White" };
    const otherBlack = { ...blackBacking, material_id: "black-2", name: "Brand C Black" };
    vi.mocked(materialApi.listLuminaBoxBackingMaterials).mockResolvedValue([whiteBacking, otherWhite, blackBacking, otherBlack]);
    vi.mocked(materialApi.createLuminaBoxMaterialDataset).mockResolvedValue(dataset);
    useLuminaBoxMaterialNavigation.setState({ captureRequest: null });
    render(<LuminaBoxWorkspace />);
    fireEvent.click(screen.getByTestId("lumina-box-home-material"));
    await screen.findByTestId("box-material-create-form");
    fireEvent.click(screen.getByRole("combobox", { name: "白色背板" }));
    fireEvent.click(screen.getByRole("option", { name: "Brand B White" }));
    fireEvent.click(screen.getByRole("combobox", { name: "黑色背板" }));
    fireEvent.click(screen.getByRole("option", { name: "Brand C Black" }));
    fireEvent.change(screen.getByLabelText("耗材名称"), { target: { value: "First" } });
    fireEvent.click(screen.getByRole("button", { name: "开始采集" }));
    await screen.findByTestId("box-material-measurements");

    fireEvent.click(screen.getByTestId("lumina-box-back-home"));
    fireEvent.click(await screen.findByTestId("lumina-box-home-material"));
    const form = await screen.findByTestId("box-material-create-form");
    await waitFor(() => expect(form).toBeVisible());
    expect(within(form).getByLabelText("耗材名称")).toHaveValue("");
    expect(within(form).getByRole("combobox", { name: "白色背板" })).toHaveTextContent(translations.lumina_box_backing_select.zh);
    expect(within(form).getByRole("combobox", { name: "黑色背板" })).toHaveTextContent(translations.lumina_box_backing_select.zh);
    expect(within(form).getByRole("combobox", { name: "白色背板" })).not.toHaveTextContent("Brand B White");
    expect(within(form).getByRole("combobox", { name: "黑色背板" })).not.toHaveTextContent("Brand C Black");
    fireEvent.change(within(form).getByLabelText("耗材名称"), { target: { value: "Second" } });
    expect(within(form).getByRole("button", { name: "开始采集" })).toBeDisabled();
    fireEvent.click(within(form).getByRole("combobox", { name: "白色背板" }));
    fireEvent.click(screen.getByRole("option", { name: "Brand B White" }));
    expect(within(form).getByRole("button", { name: "开始采集" })).toBeDisabled();
  });

  it("renders RGB color swatches on measured cells and inspected reading, plus remaining-slot feedback when incomplete", async () => {
    const partial = singleMaterial();
    const neutralId = partial.selected_capture_ids["R:W:0.16"];
    partial.captures = partial.captures.map((item) => item.record_id === neutralId
      ? { ...item, reflectance_percent_xyz: [50, 50, 50] }
      : item);
    delete partial.selected_capture_ids["R:W:0.08"];
    delete partial.selected_capture_ids["R:K:0.16"];
    dataset = partial;
    render(<LuminaBoxMaterialPanel />);
    await screen.findByTestId("box-material-measurements");
    expect(screen.getByTestId("box-material-swatch-R:W:0.16")).toHaveStyle({ backgroundColor: "rgb(188, 188, 188)" });
    expect(screen.queryByTestId("box-material-swatch-R:W:0.08")).not.toBeInTheDocument();
    expect(screen.getByTestId("box-material-cell-R:W:0.08")).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByTestId("box-material-remaining-hint")).toHaveTextContent("还剩 2 个样片未测 · 下一个：黑底 · 0.16 mm");
    expect(screen.getByRole("button", { name: "计算耗材数据" })).toBeDisabled();

    fireEvent.click(screen.getByTestId("box-material-cell-R:W:0.16"));
    expect(screen.getByTestId("box-material-inspected-swatch")).toHaveStyle({ backgroundColor: "rgb(188, 188, 188)" });
  });

  it("saves only the universal profile after calculating, without the high-precision save", async () => {
    render(<LuminaBoxMaterialPanel />);
    await screen.findByTestId("box-material-measurements");
    expect(screen.queryByRole("button", { name: "保存通用耗材档案" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "保存高精度耗材档案" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "同时保存两种档案" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "计算耗材数据" }));
    const compat = await screen.findByRole("button", { name: "保存通用耗材档案" });
    await waitFor(() => expect(compat).not.toBeDisabled());
    fireEvent.click(compat);
    await screen.findByText(translations.lumina_box_material_compat_saved.zh);
    expect(materialApi.generateLuminaBoxCompatArchive).toHaveBeenCalledWith(dataset.dataset_id);
    expect(materialApi.saveLuminaBoxMaterialArchive).not.toHaveBeenCalled();
    expect(materialApi.startLuminaBoxMaterialFit).toHaveBeenCalledTimes(1);
  });

  it("keeps the save buttons unavailable while readings are missing", async () => {
    const partial = singleMaterial();
    delete partial.selected_capture_ids["R:K:0.16"];
    dataset = partial;
    render(<LuminaBoxMaterialPanel />);
    await screen.findByTestId("box-material-measurements");
    expect(screen.getByTestId("box-material-remaining-hint")).toHaveTextContent("还剩 1 个样片未测");
    expect(screen.getByRole("button", { name: "计算耗材数据" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "保存通用耗材档案" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "保存高精度耗材档案" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "同时保存两种档案" })).not.toBeInTheDocument();
  });

  it("shows the backing-readings message when the universal profile cannot be saved", async () => {
    vi.mocked(materialApi.generateLuminaBoxCompatArchive).mockRejectedValue({
      response: { status: 422, data: { detail: "Compatibility base readings are unavailable" } },
    });
    render(<LuminaBoxMaterialPanel />);
    await screen.findByTestId("box-material-measurements");
    fireEvent.click(screen.getByRole("button", { name: "计算耗材数据" }));
    fireEvent.click(await screen.findByRole("button", { name: "保存通用耗材档案" }));
    await screen.findByText(translations.lumina_box_bg_error_compat_base_unavailable.zh);
  });

  it("names the missing backing side and thickness step when readings are incomplete", async () => {
    // Verbatim real backend producer string (core _require_pairs), not a hand-made ideal format.
    vi.mocked(materialApi.generateLuminaBoxCompatArchive).mockRejectedValue({
      response: { status: 422, data: { detail: "Complete the missing readings: W/0.08, K/1.28" } },
    });
    render(<LuminaBoxMaterialPanel />);
    await screen.findByTestId("box-material-measurements");
    fireEvent.click(screen.getByRole("button", { name: "计算耗材数据" }));
    fireEvent.click(await screen.findByRole("button", { name: "保存通用耗材档案" }));
    const detail = await screen.findByTestId("box-material-compat-missing");
    expect(detail).toHaveTextContent("还剩 2 个样片未测");
    expect(detail).toHaveTextContent("白底 · 0.08 mm");
    expect(detail).toHaveTextContent("黑底 · 1.28 mm");
  });

  it("names the missing backing side and step from the real backing-readings detail", async () => {
    // Verbatim real backend producer string (backing_material_snapshot: white role
    // missing the 0.64 coated step on its black opposite backing).
    vi.mocked(materialApi.generateLuminaBoxCompatArchive).mockRejectedValue({
      response: { status: 422, data: { detail: "Complete the missing backing readings: K/0.64" } },
    });
    render(<LuminaBoxMaterialPanel />);
    await screen.findByTestId("box-material-measurements");
    fireEvent.click(screen.getByRole("button", { name: "计算耗材数据" }));
    fireEvent.click(await screen.findByRole("button", { name: "保存通用耗材档案" }));
    const detail = await screen.findByTestId("box-material-compat-missing");
    expect(detail).toHaveTextContent("还剩 1 个样片未测");
    expect(detail).toHaveTextContent("黑底 · 0.64 mm");
    expect(detail).not.toHaveTextContent("白底");
  });

  it("saves both profiles in sequence and reports each result", async () => {
    render(<LuminaBoxMaterialPanel />);
    await screen.findByTestId("box-material-measurements");
    fireEvent.click(screen.getByRole("button", { name: "计算耗材数据" }));
    fireEvent.click(await screen.findByRole("button", { name: "同时保存两种档案" }));
    const report = within(await screen.findByTestId("box-material-save-report"));
    expect(report.getByText(translations.lumina_box_material_saved.zh)).toBeInTheDocument();
    expect(report.getByText(translations.lumina_box_material_save_universal_done.zh)).toBeInTheDocument();
    expect(materialApi.saveLuminaBoxMaterialArchive).toHaveBeenCalledWith(gradientRun.fit_id, expect.objectContaining({ overwrite: false }));
    expect(materialApi.generateLuminaBoxCompatArchive).toHaveBeenCalledWith(dataset.dataset_id);
  });

  it("still saves the universal profile and reports the high-precision failure when that save fails", async () => {
    vi.mocked(materialApi.saveLuminaBoxMaterialArchive).mockRejectedValueOnce(new Error("offline"));
    render(<LuminaBoxMaterialPanel />);
    await screen.findByTestId("box-material-measurements");
    fireEvent.click(screen.getByRole("button", { name: "计算耗材数据" }));
    fireEvent.click(await screen.findByRole("button", { name: "同时保存两种档案" }));
    const report = within(await screen.findByTestId("box-material-save-report"));
    expect(report.getByText(translations.lumina_box_material_save_high_failed.zh)).toBeInTheDocument();
    expect(report.getByText(translations.lumina_box_material_save_failed.zh)).toBeInTheDocument();
    expect(report.getByText(translations.lumina_box_material_save_universal_done.zh)).toBeInTheDocument();
    expect(materialApi.generateLuminaBoxCompatArchive).toHaveBeenCalledWith(dataset.dataset_id);
  });

  it("still saves the high-precision profile and reports the universal failure when that save fails", async () => {
    vi.mocked(materialApi.generateLuminaBoxCompatArchive).mockRejectedValue({
      response: { status: 422, data: { detail: "Compatibility base readings are unavailable" } },
    });
    render(<LuminaBoxMaterialPanel />);
    await screen.findByTestId("box-material-measurements");
    fireEvent.click(screen.getByRole("button", { name: "计算耗材数据" }));
    fireEvent.click(await screen.findByRole("button", { name: "同时保存两种档案" }));
    const report = within(await screen.findByTestId("box-material-save-report"));
    expect(report.getByText(translations.lumina_box_material_saved.zh)).toBeInTheDocument();
    expect(report.getByText(translations.lumina_box_material_save_universal_failed.zh)).toBeInTheDocument();
    expect(report.getByText(translations.lumina_box_bg_error_compat_base_unavailable.zh)).toBeInTheDocument();
    expect(materialApi.saveLuminaBoxMaterialArchive).toHaveBeenCalledWith(gradientRun.fit_id, expect.objectContaining({ overwrite: false }));
  });

  it("preserves backing and material form input across task switches", async () => {
    useLuminaBoxMaterialNavigation.setState({ captureRequest: null, creationKind: "backing" });
    vi.mocked(captureApi.listBackedGradientDatasets).mockResolvedValue([]);
    const view = render(<LuminaBoxMaterialPanel task="backing" />);
    await screen.findByTestId("box-backing-create-form");
    fireEvent.change(screen.getByLabelText("耗材名称"), { target: { value: "My New White" } });

    view.rerender(<LuminaBoxMaterialPanel task="material" />);
    const materialForm = await screen.findByTestId("box-material-create-form");
    await waitFor(() => expect(materialForm).toBeVisible());
    fireEvent.change(within(materialForm).getByLabelText("耗材名称"), { target: { value: "Half Typed Red" } });

    view.rerender(<LuminaBoxMaterialPanel task="backing" />);
    const backingForm = await screen.findByTestId("box-backing-create-form");
    await waitFor(() => expect(backingForm).toBeVisible());
    expect(within(backingForm).getByLabelText("耗材名称")).toHaveValue("My New White");

    view.rerender(<LuminaBoxMaterialPanel task="material" />);
    await waitFor(() => expect(materialForm).toBeVisible());
    expect(within(materialForm).getByLabelText("耗材名称")).toHaveValue("Half Typed Red");
  });

  it("lands on the material task when a backing dataset is loaded, without showing backing setup", async () => {
    dataset = separateWhiteBacking();
    useLuminaBoxMaterialNavigation.setState({ captureRequest: { datasetId: dataset.dataset_id, materialSymbol: "W" } });
    const view = render(<LuminaBoxMaterialPanel task="backing" />);
    await screen.findByTestId("box-material-measurements");
    expect(screen.getByRole("heading", { name: "采集背板" })).toBeInTheDocument();

    view.rerender(<LuminaBoxMaterialPanel task="material" />);
    const materialForm = await screen.findByTestId("box-material-create-form");
    await waitFor(() => expect(materialForm).toBeVisible());
    expect(screen.getByRole("heading", { name: "采集新耗材" })).toBeInTheDocument();
    expect(screen.getByTestId("lumina-box-capture-step-1")).toHaveAttribute("data-state", "current");
    expect(screen.queryByTestId("box-backing-create-form")).not.toBeInTheDocument();

    // Cancelling the new-material form returns to the untouched backing capture.
    fireEvent.click(within(materialForm).getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.getByTestId("box-material-measurements")).toBeVisible());
    expect(screen.getByRole("heading", { name: "采集背板" })).toBeInTheDocument();

    view.rerender(<LuminaBoxMaterialPanel task="backing" />);
    await waitFor(() => expect(screen.getByTestId("box-material-measurements")).toBeVisible());
    expect(screen.getByRole("heading", { name: "采集背板" })).toBeInTheDocument();
    expect(screen.queryByTestId("lumina-box-capture-steps")).not.toBeInTheDocument();
  });

  it("offers another material after saving and cancel keeps the completed capture", async () => {
    render(<LuminaBoxMaterialPanel />);
    await screen.findByTestId("box-material-measurements");
    expect(screen.queryByRole("button", { name: "新建耗材档案" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "计算耗材数据" }));
    const save = await screen.findByTestId("box-material-save-high-precision");
    expect(screen.queryByRole("button", { name: "采集下一种耗材" })).not.toBeInTheDocument();
    fireEvent.click(save);
    fireEvent.click(await screen.findByRole("button", { name: "采集下一种耗材" }));
    const form = await screen.findByTestId("box-material-create-form");
    expect(form).toBeVisible();
    expect(within(form).getByLabelText("耗材名称")).toHaveValue("");
    expect(within(form).getByRole("combobox", { name: "白色背板" })).toHaveTextContent(translations.lumina_box_backing_select.zh);
    expect(within(form).getByRole("combobox", { name: "黑色背板" })).toHaveTextContent(translations.lumina_box_backing_select.zh);
    expect(materialApi.createLuminaBoxMaterialDataset).not.toHaveBeenCalled();
    fireEvent.click(within(form).getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.getByTestId("box-material-measurements")).toBeVisible());
    expect(within(screen.getByTestId("box-material-toolbar")).getByRole("heading", { name: "PETG Red" })).toBeInTheDocument();
  });

  it("opens a new backing form from a loaded backing dataset and cancel keeps the old capture", async () => {
    dataset = separateWhiteBacking();
    useLuminaBoxMaterialNavigation.setState({ captureRequest: { datasetId: dataset.dataset_id, materialSymbol: "W" } });
    render(<LuminaBoxMaterialPanel task="backing" />);
    await screen.findByTestId("box-material-measurements");
    fireEvent.click(within(screen.getByTestId("box-material-toolbar")).getByRole("button", { name: "新建背板档案" }));
    const form = await screen.findByTestId("box-backing-create-form");
    expect(form).toBeVisible();
    fireEvent.click(within(form).getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.getByTestId("box-material-measurements")).toBeVisible());
    expect(screen.getByRole("heading", { name: "采集背板" })).toBeInTheDocument();
  });

  it("stays on step three without save buttons when calculation fails", async () => {
    vi.mocked(materialApi.startLuminaBoxMaterialFit).mockResolvedValue({ ...gradientRun, fit_id: "fit-failed",
      dataset_id: dataset.dataset_id, dataset_revision: dataset.revision, fit_mode: "material",
      material_symbol: "R", reference_id: reference.reference_id, status: "failed", progress: 0.4 });
    render(<LuminaBoxMaterialPanel />);
    await screen.findByTestId("box-material-measurements");
    fireEvent.click(screen.getByRole("button", { name: "计算耗材数据" }));
    await screen.findByText(translations.lumina_box_material_fit_failed.zh);
    expect(screen.getByTestId("lumina-box-capture-step-3")).toHaveAttribute("data-state", "current");
    expect(screen.getByTestId("lumina-box-capture-step-4")).toHaveAttribute("data-state", "upcoming");
    expect(screen.queryByRole("button", { name: "保存高精度耗材档案" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "保存通用耗材档案" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "同时保存两种档案" })).not.toBeInTheDocument();
  });

});
