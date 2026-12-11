import { useEffect, useRef, useState, type FormEvent } from "react";
import { motion } from "framer-motion";
import type { BackedGradientSymbol } from "../api/luminaBoxBackedGradient";
import {
  createLuminaBoxBackingMaterialDataset, createLuminaBoxMaterialDataset, createLuminaBoxBlackWhitePair,
  generateLuminaBoxCompatArchive,
  listLuminaBoxBackingReferences, listLuminaBoxBackingMaterials,
  type LuminaBoxBackingReference, type LuminaBoxMaterialDataset, type LuminaBoxBackingMaterial, type LuminaBoxBackingMaterialRequest, type LuminaBoxBlackWhitePairRequest,
} from "../api/luminaBoxMaterials";
import { getLuminaBoxSerialApi } from "../api/luminaBoxSerial";
import { useLuminaBoxBackedGradient } from "../hooks/useLuminaBoxBackedGradient";
import { useLuminaBoxMaterialFit } from "../hooks/useLuminaBoxMaterialFit";
import { useWorkspaceMode } from "../hooks/useWorkspaceMode";
import { useI18n } from "../i18n/context";
import { useLuminaBoxMaterialNavigation } from "../stores/luminaBoxMaterialNavigation";
import { backedGradientErrorKey, compatMissingReadings, savedBackedGradientMaterialSymbols, type CompatMissingReading } from "../utils/luminaBoxBackedGradientCapture";
import LuminaBoxMaterialCapture, { boxMaterialInputClass, luminaBoxMaterialProgress, luminaBoxNextUnmeasuredSlot } from "./LuminaBoxMaterialCapture";
import LuminaBoxBackingSetup from "./LuminaBoxBackingSetup";
import LuminaBoxCaptureSteps from "./LuminaBoxCaptureSteps";
import LuminaBoxConnectionDiagnostics from "./LuminaBoxConnectionDiagnostics";
import LuminaBoxConnectionStatus from "./LuminaBoxConnectionStatus";
import LuminaBoxFirstTimeGuide from "./LuminaBoxFirstTimeGuide";
import LuminaBoxProgressBar from "./LuminaBoxProgressBar";
import Button from "./ui/Button";
import Dropdown from "./ui/Dropdown";
import { cardClass, cardDividerClass, resolvePanelSurfaceClass, StatusBanner, wellClass, workstationFieldLabelClass } from "./ui/panelPrimitives";

const initialForm = { name: "", brand: "", material_type: "" };
const MATERIAL_TYPE_PRESETS = ["PLA", "PETG", "ABS", "ASA", "TPU"] as const;
const CUSTOM_MATERIAL_TYPE_OPTION = "__custom__";

type MaterialTypePreset = (typeof MATERIAL_TYPE_PRESETS)[number];

const isMaterialTypePreset = (value: string): value is MaterialTypePreset =>
  MATERIAL_TYPE_PRESETS.some((preset) => preset === value);

const materialTypeChoiceFor = (value: string) =>
  isMaterialTypePreset(value) ? value : value ? CUSTOM_MATERIAL_TYPE_OPTION : "";

/**
 * Keep only backing selections the user explicitly made in this form that
 * still point at a ready backing. Never invent a selection: a blank new
 * material must start with both backings empty, no matter which ready
 * backings exist or what was chosen for a previous material.
 * 仅保留用户在当前表单中明确选择且仍可用的背板，空白新建绝不自动选择。 */
const pruneBackingSelection = (
  materials: LuminaBoxBackingMaterial[],
  current: { W: string; K: string },
) => {
  const pick = (role: "W" | "K") =>
    materials.some((item) => item.role === role && item.status === "ready" && item.material_id === current[role])
      ? current[role] : "";
  return { W: pick("W"), K: pick("K") };
};

/**
 * Resolve the backings an existing material is already bound to, for the
 * explicit "reconfigure backings" form only. Prefers the bound material ids
 * and falls back to the bound reference names; anything unresolvable stays
 * empty for the user to choose. This prefill never applies to a blank new
 * material. 仅在明确重新配置既有耗材时预填其已绑定背板。 */
const boundBackingSelection = (
  materials: LuminaBoxBackingMaterial[],
  bound?: { W: LuminaBoxBackingMaterial; K: LuminaBoxBackingMaterial },
  reference?: { white_name?: string; black_name?: string; brand?: string; material_type?: string },
) => {
  const pick = (role: "W" | "K") => {
    const ready = materials.filter((item) => item.role === role && item.status === "ready");
    const boundId = bound?.[role]?.material_id;
    if (boundId && ready.some((item) => item.material_id === boundId)) return boundId;
    const boundName = role === "W" ? reference?.white_name : reference?.black_name;
    if (!boundName) return "";
    const byName = ready.filter((item) => item.name === boundName);
    if (byName.length === 1) return byName[0].material_id;
    if (reference?.brand || reference?.material_type) {
      const exact = byName.find((item) => (item.brand ?? "") === (reference.brand ?? "")
        && (item.material_type ?? "") === (reference.material_type ?? ""));
      if (exact) return exact.material_id;
    }
    return byName[0]?.material_id ?? "";
  };
  return { W: pick("W"), K: pick("K") };
};

export default function LuminaBoxMaterialPanel({ task, taskEntry }: { task?: "material" | "backing"; taskEntry?: number }) {
  const { t, lang } = useI18n();
  const workspace = useWorkspaceMode();
  const navigation = useLuminaBoxMaterialNavigation();
  const taskMode = task ?? navigation.creationKind;
  const initialRequest = useRef(navigation.captureRequest);
  const capture = useLuminaBoxBackedGradient({ researchFits: false,
    initialDatasetId: initialRequest.current?.datasetId,
    initialTarget: initialRequest.current ? { material_symbol: initialRequest.current.materialSymbol,
      backing: initialRequest.current.materialSymbol === "W" ? "K" : "W", sample_role: "coated" } : undefined,
  });
  const dataset = capture.dataset as LuminaBoxMaterialDataset | null;
  const [references, setReferences] = useState<LuminaBoxBackingReference[]>([]);
  const [backingMaterials, setBackingMaterials] = useState<LuminaBoxBackingMaterial[]>([]);
  const [backingSelection, setBackingSelection] = useState({ W: "", K: "" });
  const [form, setForm] = useState(initialForm);
  const [materialTypeChoice, setMaterialTypeChoice] = useState("");
  const [customMaterialType, setCustomMaterialType] = useState("");
  const [creating, setCreating] = useState<"material" | "backing" | null>(initialRequest.current ? null : taskMode);
  const [confirmDiscardPending, setConfirmDiscardPending] = useState(false);
  const [referenceError, setReferenceError] = useState(false);
  const [referenceLoading, setReferenceLoading] = useState(true);
  const [showLoadingHint, setShowLoadingHint] = useState(false);
  const [referenceAttempt, setReferenceAttempt] = useState(0);
  const [compatBusy, setCompatBusy] = useState(false);
  const [compatSaved, setCompatSaved] = useState<Awaited<ReturnType<typeof generateLuminaBoxCompatArchive>> | null>(null);
  const [compatError, setCompatError] = useState<string | null>(null);
  const [compatMissing, setCompatMissing] = useState<CompatMissingReading[]>([]);
  const [bothSaveBusy, setBothSaveBusy] = useState(false);
  const [saveReport, setSaveReport] = useState<{ high: boolean; universal: boolean } | null>(null);
  const backingWorkflow = dataset?.workflow?.kind === "backing_material" ? dataset.workflow : undefined;
  const backing = !!backingWorkflow;
  const materialWorkflow = dataset?.workflow?.kind === "material" ? dataset.workflow : undefined;
  const savedSymbols = dataset ? savedBackedGradientMaterialSymbols(dataset) : [];
  const symbol = materialWorkflow?.material_symbol ?? backingWorkflow?.material_symbol
    ?? (savedSymbols.includes(capture.draft.target.material_symbol) ? capture.draft.target.material_symbol
      : savedSymbols[0] ?? capture.draft.target.material_symbol);
  const listedReference = materialWorkflow
    ? references.find((item) => item.reference_id === materialWorkflow.reference_id
      || !!materialWorkflow.backing_id && item.backing_id === materialWorkflow.backing_id)
    : references.find((item) => item.source_dataset_id === dataset?.dataset_id);
  const boundReference = materialWorkflow?.backing_reference ? { ...listedReference, ...materialWorkflow.backing_reference,
    white_name: materialWorkflow.backing_reference.white_name || listedReference?.white_name,
    black_name: materialWorkflow.backing_reference.black_name || listedReference?.black_name } : listedReference;
  const boundReferenceId = materialWorkflow ? materialWorkflow.reference_id : backing ? "" : boundReference?.reference_id ?? "";
  const backingId = dataset?.workflow?.kind === "material" ? dataset.workflow.backing_id : boundReference?.backing_id;
  const fit = useLuminaBoxMaterialFit(dataset?.dataset_id ?? "", symbol, boundReferenceId, backingWorkflow ? "backing_material" : backing, backingId);
  const progress = luminaBoxMaterialProgress(dataset, symbol, false);
  const complete = progress.count === progress.total;
  const remainingCount = progress.total - progress.count;
  const nextUnmeasured = !complete && dataset ? luminaBoxNextUnmeasuredSlot(dataset, symbol, false) : null;
  const nextUnmeasuredLabel = nextUnmeasured
    ? nextUnmeasured.target.sample_role === "bare_backing"
      ? t(nextUnmeasured.target.backing === "W" ? "lumina_box_material_bare_white" : "lumina_box_material_bare_black")
      : `${t(nextUnmeasured.target.backing === "W" ? "lumina_box_material_white_backing" : "lumina_box_material_black_backing")} · ${nextUnmeasured.thickness.toFixed(2)} mm`
    : "";
  const locked = capture.contextBlocked || !!capture.datasetBusy;
  const selectionLocked = locked || capture.hasUnsavedManual;
  const formMode = creating ?? (!dataset && !capture.datasetBusy ? "material" : null);
  const materialLabel = (item: LuminaBoxMaterialDataset, selected: BackedGradientSymbol) => {
    if (item.workflow) return item.name;
    const name = item.materials[selected]?.trim();
    return name && name !== selected ? name
      : [item.material_type, t(`lumina_box_material_color_${selected.toLowerCase()}`)].filter(Boolean).join(lang === "zh" ? "" : " ");
  };
  const archiveRequest = initialRequest.current?.archive ? initialRequest.current : navigation.lastCaptureArchive;
  const archiveIdentity = archiveRequest?.datasetId === dataset?.dataset_id && archiveRequest?.materialSymbol === symbol
    ? archiveRequest.archive : undefined;
  const materialName = archiveIdentity?.name ?? (dataset ? materialLabel(dataset, symbol) : "");

  useEffect(() => { useLuminaBoxMaterialNavigation.setState({ captureRequest: null }); }, []);

  useEffect(() => {
    const timer = setTimeout(() => setShowLoadingHint(true), 350);
    return () => clearTimeout(timer);
  }, []);

  useEffect(() => {
    let active = true;
    setReferenceLoading(true);
    setReferenceError(false);
    void Promise.all([listLuminaBoxBackingReferences(), listLuminaBoxBackingMaterials()]).then(([items, materials]) => {
      if (!active) return;
      setReferences(items);
      setBackingMaterials(materials);
      setBackingSelection((selected) => pruneBackingSelection(materials, selected));
    }).catch(() => { if (active) setReferenceError(true); })
      .finally(() => { if (active) setReferenceLoading(false); });
    return () => { active = false; };
  }, [referenceAttempt]);

  useEffect(() => {
    if (fit.run?.status === "complete") setReferenceAttempt((value) => value + 1);
  }, [fit.run?.fit_id, fit.run?.status]);

  const backingLabel = (item: LuminaBoxBackingReference, color: "white" | "black") => {
    const name = item[`${color}_name`];
    const symbol = color === "white" ? "W" : "K";
    return name && name !== symbol ? name : `${item.name} · ${t(`lumina_box_material_color_${symbol.toLowerCase()}`)}`;
  };
  // User-initiated view choices (new/cancel/submit). A slow resume landing
  // must not override a choice made while its load was still in flight.
  const creatingChoiceRef = useRef(0);
  const userSetCreating = (next: "material" | "backing" | null) => {
    creatingChoiceRef.current += 1;
    setCreating(next);
  };
  const beginMaterial = (reuseIdentity = false) => {
    const nextForm = reuseIdentity ? { ...initialForm, name: materialName, brand: archiveIdentity?.brand ?? dataset?.brand ?? "",
      material_type: archiveIdentity?.material_type ?? dataset?.material_type ?? "" } : initialForm;
    setForm(nextForm);
    setMaterialTypeChoice(materialTypeChoiceFor(nextForm.material_type));
    setCustomMaterialType(isMaterialTypePreset(nextForm.material_type) ? "" : nextForm.material_type);
    // A blank new material never inherits a backing selection. Only the
    // explicit reconfigure of the loaded material prefills its bound pair.
    setBackingSelection(reuseIdentity
      ? boundBackingSelection(backingMaterials, materialWorkflow?.backing_materials, boundReference)
      : { W: "", K: "" });
    userSetCreating("material");
  };
  // Entering a task lands on that task's own work: its open form if one was
  // left in progress, otherwise its capture when the loaded dataset belongs
  // to the task, otherwise the task's new-profile form. The other task's
  // form and readings stay untouched (hidden) in the meantime.
  const previousTaskRef = useRef(taskMode);
  const previousEntryRef = useRef(taskEntry);
  // A resume load in flight owns the landing: the entry effect must not
  // guess a form from the stale dataset kind before the target arrives.
  const pendingResumeRef = useRef<{ datasetId: string } | null>(null);
  const datasetKindRef = useRef<string | undefined>(dataset?.workflow?.kind ?? (dataset ? "material" : undefined));
  useEffect(() => {
    datasetKindRef.current = dataset?.workflow?.kind ?? (dataset ? "material" : undefined);
  }, [dataset?.workflow?.kind, dataset]);
  useEffect(() => {
    const entered = taskEntry !== previousEntryRef.current;
    previousEntryRef.current = taskEntry;
    if (!entered && previousTaskRef.current === taskMode) return;
    previousTaskRef.current = taskMode;
    if (pendingResumeRef.current) return;
    const kind = datasetKindRef.current;
    setCreating((current) => {
      if (taskMode === "backing") {
        if (current === "backing") return current;
        return kind === "backing_material" ? null : "backing";
      }
      if (current === "material") return current;
      return kind === "material" ? null : "material";
    });
  }, [taskMode, taskEntry]);

  // A resume request raised while this panel is already mounted (the
  // workspace stayed open) loads its target here and is cleared, so it is
  // consumed exactly once and cannot bounce the user back later.
  const liveCaptureRequest = useLuminaBoxMaterialNavigation((state) => state.captureRequest);
  const consumedRequestRef = useRef(initialRequest.current);
  const captureRef = useRef(capture);
  captureRef.current = capture;
  useEffect(() => {
    if (!liveCaptureRequest || liveCaptureRequest === consumedRequestRef.current) return;
    consumedRequestRef.current = liveCaptureRequest;
    useLuminaBoxMaterialNavigation.setState({ captureRequest: null });
    const request = liveCaptureRequest;
    pendingResumeRef.current = request;
    const choiceAtStart = creatingChoiceRef.current;
    void (async () => {
      const loaded = await captureRef.current.loadDataset(request.datasetId, {
        material_symbol: request.materialSymbol,
        backing: request.materialSymbol === "W" ? "K" : "W", sample_role: "coated" });
      if (pendingResumeRef.current === request) pendingResumeRef.current = null;
      // Land on the resumed capture only when the load succeeded, is still
      // the pending request, and the user made no view choice meanwhile.
      // A rejected load (e.g. unsaved manual readings) keeps the current
      // work and its existing notice untouched.
      if (loaded && pendingResumeRef.current === null && creatingChoiceRef.current === choiceAtStart) {
        userSetCreating(null);
      }
    })();
  }, [liveCaptureRequest]);

  const openBacking = async (material: LuminaBoxBackingMaterial) => {
    const id = material.active_dataset_id ?? material.dataset_id;
    if (!id) return;
    const loaded = await capture.loadDataset(id, { material_symbol: material.role, backing: material.role === "W" ? "K" : "W", sample_role: "coated" });
    if (loaded) userSetCreating(null);
  };

  const createBacking = async (payload: LuminaBoxBackingMaterialRequest) => {
    const created = await capture.createDataset(payload, () => createLuminaBoxBackingMaterialDataset(payload));
    if (created) { userSetCreating(null); setReferenceAttempt((value) => value + 1); }
  };
  const createPair = async (payload: LuminaBoxBlackWhitePairRequest) => {
    const created = await capture.createDataset(payload.white, () => createLuminaBoxBlackWhitePair(payload));
    if (created) { userSetCreating(null); setReferenceAttempt((value) => value + 1); }
  };

  const create = async (event: FormEvent) => {
    event.preventDefault();
    if (selectionLocked || !backingSelection.W || !backingSelection.K) return;
    const payload = { name: form.name.trim(), brand: form.brand.trim(), material_type: form.material_type.trim() };
    const created = await capture.createDataset(payload, () => createLuminaBoxMaterialDataset({ ...payload,
      white_backing_id: backingSelection.W, black_backing_id: backingSelection.K }));
    if (created) {
      userSetCreating(null);
      setForm(initialForm);
      setMaterialTypeChoice("");
      setCustomMaterialType("");
      setBackingSelection({ W: "", K: "" });
    }
  };
  const selectedRecordIds = Object.entries(dataset?.selected_capture_ids ?? {})
    .filter(([slot]) => backingWorkflow ? slot === `bare:${symbol}` || slot.startsWith(`${symbol}:`)
      : slot.startsWith(`${symbol}:`))
    .map(([, id]) => id).sort();
  const fittedRecordIds = fit.result?.selected_record_ids?.slice().sort();
  const stale = fit.run?.status === "complete" && (fittedRecordIds
    ? selectedRecordIds.length !== fittedRecordIds.length || selectedRecordIds.some((id, index) => id !== fittedRecordIds[index])
    : fit.run.dataset_revision !== dataset?.revision);
  const previewRgb = fit.result?.estimated_rgb;
  const hasFreshResult = !!fit.result && fit.result.status !== "not_converged" && !stale;
  const oppositeMaterial = backingWorkflow ? backingMaterials.find((item) => item.material_id === backingWorkflow.opposite_material_id) : undefined;
  const activeBackingMaterial = backingWorkflow ? backingMaterials.find((item) => item.material_id === backingWorkflow.backing_material_id) : undefined;
  const backingReadyForThisCapture = !stale && activeBackingMaterial?.status === "ready"
    && activeBackingMaterial.dataset_id === dataset?.dataset_id && activeBackingMaterial.dataset_revision === dataset?.revision;
  const awaitingOpposite = fit.result?.status === "awaiting_opposite" && !backingReadyForThisCapture;
  const hasBackingPair = (["W", "K"] as const).every((role) => backingMaterials.some((item) => item.role === role && item.status === "ready"));
  const effectiveFormMode = formMode === "material" && !referenceLoading && !referenceError && !hasBackingPair
    ? "backing"
    : formMode;
  const needsPartner = !!backingWorkflow && oppositeMaterial?.status !== "ready";
  // Title and steps follow the content actually on screen (open form or the
  // loaded dataset's kind), not merely the task page that was entered.
  const backingTask = effectiveFormMode === "backing" || (!effectiveFormMode && !!backingWorkflow);
  const showCaptureSteps = !backingTask;
  const captureStep: 1 | 2 | 3 | 4 = !dataset || effectiveFormMode ? 1 : !complete ? 2 : hasFreshResult ? 4 : 3;
  // Once a form has been shown it stays mounted (hidden) when the other task
  // or a capture takes over, so half-filled inputs survive task round trips.
  const [backingFormShown, setBackingFormShown] = useState(false);
  const [materialFormShown, setMaterialFormShown] = useState(false);
  useEffect(() => { if (effectiveFormMode === "backing") setBackingFormShown(true); }, [effectiveFormMode]);
  useEffect(() => { if (effectiveFormMode === "material") setMaterialFormShown(true); }, [effectiveFormMode]);

  useEffect(() => { setCompatSaved(null); setCompatError(null); setCompatMissing([]); setSaveReport(null); }, [dataset?.dataset_id, dataset?.revision, symbol]);

  const runCompatSave = async (): Promise<boolean> => {
    if (!dataset || compatBusy) return false;
    setCompatBusy(true);
    setCompatError(null);
    setCompatMissing([]);
    try {
      setCompatSaved(await generateLuminaBoxCompatArchive(dataset.dataset_id));
      return true;
    } catch (cause: unknown) {
      setCompatMissing(compatMissingReadings(cause));
      setCompatError(t(backedGradientErrorKey(cause, "lumina_box_material_compat_failed")));
      return false;
    } finally {
      setCompatBusy(false);
    }
  };

  const createCompatArchive = () => { setSaveReport(null); void runCompatSave(); };

  const saveMetadata = { name: materialName, brand: archiveIdentity?.brand ?? dataset?.brand ?? "",
    material_type: archiveIdentity?.material_type ?? dataset?.material_type ?? "", notes: dataset?.notes ?? "" };
  const saveBusy = !!fit.busy || compatBusy || bothSaveBusy;

  const saveHighPrecision = () => { setSaveReport(null); void fit.save(saveMetadata); };

  const saveBothArchives = async () => {
    if (!dataset || saveBusy) return;
    setSaveReport(null);
    setBothSaveBusy(true);
    const high = fit.saved ? true : await fit.save(saveMetadata);
    const universal = compatSaved ? true : await runCompatSave();
    setSaveReport({ high, universal });
    setBothSaveBusy(false);
  };

  return <motion.section
    className={resolvePanelSurfaceClass(workspace.mode)}
    data-testid="lumina-box-material-panel"
    initial={{ opacity: 0, y: 20 }}
    animate={{ opacity: 1, y: 0 }}
    transition={{ duration: 0.3, ease: "easeOut" }}
  >
    <div className="mx-auto flex max-w-6xl flex-col gap-5 pb-6 text-slate-900 dark:text-slate-100">
      <section className={`${cardClass} space-y-5 p-5`}>
        <div className="space-y-1">
          <h2 className="text-xl font-bold">{t(backingTask ? "lumina_box_home_backing_title" : "lumina_box_home_new_material_title")}</h2>
        </div>
        {showCaptureSteps ? <LuminaBoxCaptureSteps currentStep={captureStep} /> : null}
        <div className="flex flex-wrap items-center justify-between gap-3" data-testid="box-material-toolbar">
          <div className="flex flex-wrap items-center gap-3">
            {/* The new-profile action follows the content on screen (a resumed
                backing capture in the material shell still offers backing). */}
            {!backingTask && effectiveFormMode !== "material" ? <Button label={t("lumina_box_material_new")} variant="secondary"
              disabled={selectionLocked || (!referenceLoading && !hasBackingPair)} onClick={() => beginMaterial()} /> : null}
            {backingTask && effectiveFormMode !== "backing" ? <Button label={t("lumina_box_backing_new_profile")} variant="secondary"
              disabled={selectionLocked} onClick={() => userSetCreating("backing")} /> : null}
          </div>
          {dataset && !effectiveFormMode ? (
            <LuminaBoxConnectionStatus
              status={capture.serial.status}
              onConnect={capture.connect}
              onDisconnect={() => void capture.serial.disconnect()}
              disabled={!getLuminaBoxSerialApi() || locked}
            />
          ) : null}
        </div>
        {effectiveFormMode && referenceLoading && showLoadingHint ? <p role="status">{t("lumina_box_material_loading")}</p> : null}
        {effectiveFormMode === "backing" && !referenceLoading && !hasBackingPair && !referenceError ? (
          <LuminaBoxFirstTimeGuide />
        ) : null}
        {!referenceLoading && !referenceError && (effectiveFormMode === "backing" || backingFormShown) ? <div hidden={effectiveFormMode !== "backing"} inert={effectiveFormMode !== "backing"}>
          <LuminaBoxBackingSetup materials={backingMaterials} locked={selectionLocked}
            busy={capture.datasetBusy === "create"} onStart={createBacking} onStartPair={createPair}
            onCancel={dataset ? () => userSetCreating(null) : undefined} />
        </div> : null}
        {!referenceLoading && hasBackingPair && (effectiveFormMode === "material" || materialFormShown) ? <div hidden={effectiveFormMode !== "material"} inert={effectiveFormMode !== "material"}><form className={`${cardDividerClass} space-y-4 pt-4`} onSubmit={(event) => void create(event)} data-testid="box-material-create-form">
          <h3 className="text-base font-semibold">{t("lumina_box_material_new")}</h3>
          <div className="grid gap-4 sm:grid-cols-2">
            {(["name", "brand"] as const).map((field) => <label key={field} className={`flex min-w-0 flex-col gap-1.5 ${workstationFieldLabelClass}`}>{t(`lumina_box_material_${field}`)}
              <input className={boxMaterialInputClass} required={field === "name"} maxLength={200} value={form[field]} disabled={locked} onChange={(event) => setForm({ ...form, [field]: event.target.value })} />
            </label>)}
            <Dropdown label={t("lumina_box_material_material_type")} value={materialTypeChoice} disabled={locked}
              placeholder={t("lumina_box_material_type_select")}
              options={[
                ...MATERIAL_TYPE_PRESETS.map((preset) => ({ value: preset, label: preset })),
                { value: CUSTOM_MATERIAL_TYPE_OPTION, label: t("lumina_box_material_type_custom") },
              ]}
              onChange={(choice) => {
                setMaterialTypeChoice(choice);
                const materialType = choice === CUSTOM_MATERIAL_TYPE_OPTION ? customMaterialType : choice;
                setForm((current) => ({ ...current, material_type: materialType }));
              }} />
            {materialTypeChoice === CUSTOM_MATERIAL_TYPE_OPTION ? <label className={`flex min-w-0 flex-col gap-1.5 ${workstationFieldLabelClass}`}>
              {t("lumina_box_material_type_custom_input")}
              <input className={boxMaterialInputClass} maxLength={200} value={customMaterialType} disabled={locked}
                placeholder={t("lumina_box_material_type_custom_placeholder")}
                onChange={(event) => {
                  const value = event.target.value;
                  setCustomMaterialType(value);
                  setForm((current) => ({ ...current, material_type: value }));
                }} />
            </label> : null}
          </div>
          <div className={`${wellClass} space-y-3 p-4`}>
            <h4 className="text-sm font-semibold">{t("lumina_box_material_backing_pair")}</h4>
            <div className="grid gap-4 sm:grid-cols-2">
              {(["W", "K"] as const).map((role) => <Dropdown key={role} label={t(role === "W" ? "lumina_box_backing_white" : "lumina_box_backing_black")}
                value={backingSelection[role]} disabled={locked || referenceLoading} placeholder={t("lumina_box_backing_select")}
                options={backingMaterials.filter((item) => item.role === role && item.status === "ready").map((item) => ({ value: item.material_id,
                  label: [item.name, item.brand, item.material_type].filter(Boolean).join(" · ") }))}
                onChange={(id) => setBackingSelection((selected) => ({ ...selected, [role]: id }))} />)}
            </div>
          </div>
          <div className="flex gap-2"><Button type="submit" label={t("lumina_box_material_start_capture")} loading={capture.datasetBusy === "create"}
            disabled={selectionLocked || !form.name.trim() || !backingSelection.W || !backingSelection.K} />
            {dataset ? <Button variant="secondary" label={t("lumina_box_material_cancel")} onClick={() => userSetCreating(null)} /> : null}</div>
        </form></div> : null}
        {capture.error && !capture.failedPending.length ? <StatusBanner tone="error">{capture.error}</StatusBanner> : null}
        {capture.serial.issue && ["connection_failed", "connection_lost", "operation_timeout", "wrong_device", "device_not_functioning", "no_response"].includes(capture.serial.issue)
          ? <><StatusBanner tone="error">
            <div className="space-y-3">
              <p className="font-medium">{t(`lumina_box_serial_${capture.serial.issue}`)}</p>
              {capture.serial.issue === "connection_failed" && capture.serial.status === "disconnected" ? (
                <div className="space-y-2">
                  <p className="text-sm font-medium">{t("lumina_box_connection_help_title")}</p>
                  <p className="whitespace-pre-line text-sm">{t("lumina_box_connection_help_steps")}</p>
                  {!dataset && (
                    <p className="text-sm text-slate-600 dark:text-slate-400">{t("lumina_box_manual_input_hint")}</p>
                  )}
                </div>
              ) : null}
              {dataset && progress.count > 0 ? (
                <p className="text-sm text-slate-600 dark:text-slate-400">{t("lumina_box_error_data_preserved")}</p>
              ) : null}
            </div>
          </StatusBanner>
            <LuminaBoxConnectionDiagnostics snapshot={capture.serial} /></> : null}
        {referenceError ? <StatusBanner tone="error" action={<Button size="sm" variant="secondary" label={t("lumina_box_material_retry")} onClick={() => setReferenceAttempt((value) => value + 1)} />}>
          {t("lumina_box_material_load_failed")}</StatusBanner> : null}
        {capture.captureNotice ? <StatusBanner tone="warning">{t(capture.captureNotice)}</StatusBanner> : null}
        {!capture.storageAvailable ? <StatusBanner tone="error">{t("lumina_box_material_storage_failed")}</StatusBanner> : null}
        {capture.failedPending.length ? <StatusBanner tone="error" action={<Button size="sm" label={t("lumina_box_material_retry")}
          onClick={() => { for (const item of capture.failedPending) void capture.retry(item.key); }} />}>{t("lumina_box_material_pending_save")}</StatusBanner> : null}
        {capture.pending.length > 0 || capture.serial.pendingCount > 0 ? <StatusBanner tone="warning" title={t("lumina_box_bg_pending_title")}>
          <p>{t("lumina_box_bg_pending_description")}</p>
          <div className="mt-3 space-y-2">{confirmDiscardPending ? <>
            <p>{t("lumina_box_bg_discard_confirm")}</p>
            <div className="flex flex-wrap gap-2"><Button size="sm" variant="secondary" label={t("lumina_box_bg_discard_confirm_button")}
              disabled={capture.savingCount > 0} onClick={() => { capture.discardPending(); setConfirmDiscardPending(false); }} />
              <Button size="sm" variant="secondary" label={t("lumina_box_bg_cancel")} onClick={() => setConfirmDiscardPending(false)} /></div>
          </> : <Button size="sm" variant="secondary" label={t("lumina_box_bg_discard")} disabled={capture.savingCount > 0}
            onClick={() => setConfirmDiscardPending(true)} />}</div>
        </StatusBanner> : null}
        {dataset && !formMode ? <>
          <div className={`${cardDividerClass} flex flex-wrap items-end justify-between gap-3 pt-4`}>
            <h3 className="text-base font-semibold">{backing ? dataset.name : materialName}</h3>
          </div>
          <LuminaBoxProgressBar current={progress.count} total={progress.total} />
          {capture.storageAvailable && progress.count > 0 && progress.count < progress.total ? (
            <div className="flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
              <div className="h-1.5 w-1.5 rounded-full bg-green-500" />
              <span>{t("lumina_box_progress_auto_saved")}</span>
            </div>
          ) : null}
          {!backing ? <div className={`${wellClass} flex flex-wrap items-center justify-between gap-3 p-4`} data-testid="box-material-bound-backings">
            <div className="space-y-1 text-sm"><p className="font-medium">{[t("lumina_box_material_backing_pair"), boundReference?.brand, boundReference?.material_type].filter(Boolean).join(" · ")}</p>
              {materialWorkflow?.backing_materials ? <p className="text-slate-500 dark:text-slate-400">
                {t("lumina_box_material_white_backing")}：{materialWorkflow.backing_materials.W.name} · {t("lumina_box_material_black_backing")}：{materialWorkflow.backing_materials.K.name}
              </p> : boundReference ? <p className="text-slate-500 dark:text-slate-400">
                {t("lumina_box_material_white_backing")}：{backingLabel(boundReference, "white")} · {t("lumina_box_material_black_backing")}：{backingLabel(boundReference, "black")}
              </p> : <p className="text-slate-500 dark:text-slate-400">{t(referenceLoading ? "lumina_box_material_loading" : "lumina_box_material_bound_backing_unavailable")}</p>}
            </div>
            <Button size="sm" variant="secondary" label={t("lumina_box_reconfigure_backing")} disabled={selectionLocked} onClick={() => beginMaterial(true)} />
          </div> : null}
          {backingWorkflow ? <div className={`${wellClass} p-4`}>
            <p>{t(symbol === "W" ? "lumina_box_sample_black_material" : "lumina_box_sample_white_material")}：{oppositeMaterial?.name ?? backingWorkflow.opposite_name}</p>
          </div> : null}
          <LuminaBoxMaterialCapture capture={capture} symbol={symbol} reference={false} />
          <div className={`${cardDividerClass} flex flex-wrap items-center justify-between gap-3 pt-4`}>
            <span className="text-sm text-slate-500 dark:text-slate-400">{t("lumina_box_material_total_thickness")}</span>
            <div className="flex flex-wrap items-center gap-3">
              {!complete && remainingCount > 0 ? (
                <span className="text-xs text-slate-500 dark:text-slate-400" data-testid="box-material-remaining-hint">
                  {nextUnmeasuredLabel
                    ? t("lumina_box_remaining_with_next").replace("{count}", String(remainingCount)).replace("{slot}", nextUnmeasuredLabel)
                    : t("lumina_box_remaining_count").replace("{count}", String(remainingCount))}
                </span>
              ) : null}
              <Button label={t(backingReadyForThisCapture || (hasFreshResult && !awaitingOpposite)
                ? "lumina_box_material_regenerate"
                : needsPartner ? oppositeMaterial?.status === "measured" ? "lumina_box_pair_generate" : "lumina_box_save_bw_readings"
                : fit.run ? "lumina_box_material_regenerate" : "lumina_box_material_generate")}
                variant={hasFreshResult ? "secondary" : "primary"} loading={fit.busy === "start" || fit.running}
                disabled={!complete || locked || capture.hasUnsavedManual || (!backing && !boundReferenceId) || !!fit.busy || fit.running} onClick={() => { setSaveReport(null); void fit.start(); }} />
            </div>
          </div>
        </> : null}
      </section>
      {dataset && !formMode && (fit.run || fit.error) ? <section className={`${cardClass} space-y-4 p-5`} data-testid="box-material-result">
        {fit.error ? <StatusBanner tone="error">{fit.error}</StatusBanner> : null}
        {fit.running ? <div className="space-y-2" role="status"><p className="text-sm">{t("lumina_box_material_generating")} · {Math.round((fit.run?.progress ?? 0) * 100)}%</p>
          <progress className="h-2 w-full accent-blue-500" value={fit.run?.progress ?? 0} max={1} /></div> : null}
        {fit.run?.status === "failed" || fit.result?.status === "not_converged" ? <StatusBanner tone="error">{t("lumina_box_material_fit_failed")}</StatusBanner> : null}
        {stale ? <StatusBanner tone="info">{t("lumina_box_material_updated")}</StatusBanner> : null}
        {fit.result && fit.result.status !== "not_converged" && !stale ? backing ? <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="font-medium">{awaitingOpposite
            ? t("lumina_box_backing_awaiting").replace("{name}", oppositeMaterial?.name ?? backingWorkflow?.opposite_name ?? "")
            : t("lumina_box_backing_saved")}</p>
          {awaitingOpposite ? <Button label={t(symbol === "W" ? "lumina_box_continue_black" : "lumina_box_continue_white")} disabled={selectionLocked || !oppositeMaterial}
            onClick={() => oppositeMaterial && void openBacking(oppositeMaterial)} /> : null}
          {!compatSaved ? <Button variant="secondary" label={t(compatBusy ? "lumina_box_material_compat_generating" : "lumina_box_material_compat_generate")}
            loading={compatBusy} disabled={saveBusy} data-testid="box-material-save-universal"
            onClick={() => createCompatArchive()} /> : null}
        </div>
          : <div className="space-y-3">
            <div className="flex flex-wrap items-center gap-4">
              {previewRgb?.length === 3 ? <div className="h-20 w-20 shrink-0 rounded-[10px]" aria-hidden="true" style={{ backgroundColor: `rgb(${previewRgb.map((value) => Math.max(0, Math.min(255, Math.round(value)))).join(",")})` }} /> : null}
              <div className="min-w-0 flex-1"><h3 className="text-base font-semibold">{materialName}</h3><p className="mt-1 text-sm text-slate-500 dark:text-slate-400">{t(fit.saved ? "lumina_box_material_saved" : "lumina_box_material_ready")}</p></div>
            </div>
            <div className="flex flex-wrap gap-2">
              {!fit.saved ? <Button label={t("lumina_box_material_save_high_precision")} loading={fit.busy === "save"} disabled={saveBusy}
                data-testid="box-material-save-high-precision" onClick={() => saveHighPrecision()} /> : null}
              {!compatSaved ? <Button variant="secondary" label={t(compatBusy ? "lumina_box_material_compat_generating" : "lumina_box_material_compat_generate")}
                loading={compatBusy} disabled={saveBusy} data-testid="box-material-save-universal"
                onClick={() => createCompatArchive()} /> : null}
              {!fit.saved || !compatSaved ? <Button variant="secondary" label={t("lumina_box_material_save_both")}
                loading={bothSaveBusy} disabled={saveBusy} data-testid="box-material-save-both"
                onClick={() => void saveBothArchives()} /> : null}
              {fit.saved ? <Button label={t("lumina_box_material_use_conversion")} onClick={() => navigation.useForConversion(fit.saved!.material.directory_name, symbol)} /> : null}
            </div>
            {saveReport ? <div data-testid="box-material-save-report"><StatusBanner tone={saveReport.high && saveReport.universal ? "success" : saveReport.high || saveReport.universal ? "warning" : "error"}>
              <div className="space-y-1">
                <p><span>{t(saveReport.high ? "lumina_box_material_saved" : "lumina_box_material_save_high_failed")}</span>{lang === "zh" ? "；" : "; "}<span>{t(saveReport.universal ? "lumina_box_material_save_universal_done" : "lumina_box_material_save_universal_failed")}</span>{lang === "zh" ? "。" : "."}</p>
                {!saveReport.high && fit.error ? <p>{fit.error}</p> : null}
                {!saveReport.universal && compatError ? <p>{compatError}</p> : null}
              </div>
            </StatusBanner></div> : null}
          </div> : null}
      </section> : null}
      {dataset && !formMode ? <>
        {compatSaved ? <div className="flex flex-wrap items-center justify-between gap-3">
          <StatusBanner tone="success">{t("lumina_box_material_compat_saved")}</StatusBanner>
          <Button size="sm" label={t("lumina_box_material_use_conversion")} onClick={() => navigation.useForConversion(compatSaved.material.directory_name, symbol)} />
        </div> : null}
        {compatError ? <div><StatusBanner tone="error">
          <span>{compatError}</span>
          {compatMissing.length ? <span className="mt-1 block" data-testid="box-material-compat-missing">
            {t("lumina_box_remaining_count").replace("{count}", String(compatMissing.length))} · {compatMissing.map((item) => item.thickness === "bare"
              ? t(item.backing === "W" ? "lumina_box_material_bare_white" : "lumina_box_material_bare_black")
              : `${t(item.backing === "W" ? "lumina_box_material_white_backing" : "lumina_box_material_black_backing")} · ${item.thickness} mm`).join(lang === "zh" ? "、" : ", ")}
          </span> : null}
        </StatusBanner></div> : null}
      </> : null}
    </div>
  </motion.section>;
}
