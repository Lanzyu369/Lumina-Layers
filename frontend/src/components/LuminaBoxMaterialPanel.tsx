import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { ArrowRightIcon, CheckCircleIcon, PlusIcon } from "@heroicons/react/24/outline";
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
import { backedGradientErrorKey, compatMissingReadings, materialReadings, savedBackedGradientMaterialSymbols, type CompatMissingReading } from "../utils/luminaBoxBackedGradientCapture";
import LuminaBoxMaterialCapture, { boxMaterialInputClass } from "./LuminaBoxMaterialCapture";
import LuminaBoxBackingSetup from "./LuminaBoxBackingSetup";
import LuminaBoxCaptureSteps from "./LuminaBoxCaptureSteps";
import LuminaBoxConnectionDiagnostics from "./LuminaBoxConnectionDiagnostics";
import LuminaBoxConnectionStatus from "./LuminaBoxConnectionStatus";
import LuminaBoxFirstTimeGuide from "./LuminaBoxFirstTimeGuide";
import LuminaBoxProgressBar from "./LuminaBoxProgressBar";
import Button from "./ui/Button";
import Dropdown from "./ui/Dropdown";
import HelpDot from "./ui/HelpDot";
import { cardClass, cardDividerClass, resolvePanelSurfaceClass, StatusBanner, workstationFieldLabelClass } from "./ui/panelPrimitives";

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
      const exact = byName.filter((item) => (item.brand ?? "") === (reference.brand ?? "")
        && (item.material_type ?? "") === (reference.material_type ?? ""));
      if (exact.length === 1) return exact[0].material_id;
    }
    return "";
  };
  return { W: pick("W"), K: pick("K") };
};

export interface BoxCaptureSummary {
  task: "material" | "backing";
  name: string;
  count: number;
  total: number;
  startAnother: (() => void) | null;
}

export default function LuminaBoxMaterialPanel({ task, taskEntry, onResumeChange }: {
  task?: "material" | "backing";
  taskEntry?: number;
  onResumeChange?: (summary: BoxCaptureSummary | null) => void;
}) {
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
  const panelRef = useRef<HTMLElement>(null);
  const pendingActions = useRef<HTMLDivElement>(null);
  const resultRef = useRef<HTMLElement>(null);
  const revealResult = useRef(false);
  // Step navigation made while leaving the edit form: the step to scroll to
  // once the capture view renders, and whether unconfirmed form edits should
  // be restored (not re-prefilled) on the next visit to step 1. explicit
  // 取消 or a successful submit clears the preserve flag in resetMaterialForm.
  const pendingStepScrollRef = useRef<2 | 3 | 4 | null>(null);
  const preserveEditOnReturnRef = useRef(false);
  const [reconfiguring, setReconfiguring] = useState(false);
  const [form, setForm] = useState(initialForm);
  const [materialTypeChoice, setMaterialTypeChoice] = useState("");
  const [customMaterialType, setCustomMaterialType] = useState("");
  const [creating, setCreating] = useState<"material" | "backing" | null>(initialRequest.current ? null : taskMode);
  const [confirmDiscardPending, setConfirmDiscardPending] = useState(false);
  const [referenceError, setReferenceError] = useState(false);
  const [referencesLoaded, setReferencesLoaded] = useState(false);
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
  const progress = materialReadings(dataset, symbol, false);
  const complete = progress.count === progress.total;
  const locked = capture.contextBlocked || !!capture.datasetBusy || !!capture.recordBusy || !!fit.busy || compatBusy || bothSaveBusy;
  const selectionLocked = locked || capture.hasUnsavedManual;
  const failedSamples = [...new Set(capture.failedPending.flatMap(({ request }) => {
    if (!request) return [];
    if (request.sample_role === "bare_backing") {
      return [t(request.backing === "W" ? "lumina_box_material_bare_white" : "lumina_box_material_bare_black")];
    }
    return [`${t(request.backing === "W" ? "lumina_box_material_white_backing" : "lumina_box_material_black_backing")} · ${request.overlay_mm.toFixed(2)} mm`];
  }))];
  useEffect(() => {
    if (!capture.savingCount && capture.failedPending.length && !pendingActions.current?.closest("[inert]")) {
      pendingActions.current?.scrollIntoView?.({ block: "nearest" });
    }
  }, [capture.savingCount, capture.failedPending.length]);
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
      setReferencesLoaded(true);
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
  const withBrand = (name: string, rawBrand?: string) => {
    const brand = rawBrand?.trim();
    if (!brand) return <>{name} <span className="text-xs text-slate-500 dark:text-slate-400">({t("lumina_box_brand_missing")})</span></>;
    return name.trim().toLowerCase().startsWith(brand.toLowerCase()) ? name : `${brand} ${name}`;
  };
  const backingIdentity = (role: "W" | "K") => {
    const bound = materialWorkflow?.backing_materials?.[role];
    // A pair may contain two different brands. A legacy shared reference
    // belongs only to captures without independent backing identities.
    if (bound) {
      const matching = backingMaterials.find((item) => item.role === role && item.material_id === bound.material_id
        && (!bound.version_id || item.version_id === bound.version_id));
      return withBrand(bound.name, bound.brand?.trim() || matching?.brand);
    }
    if (!boundReference) return null;
    const legacyName = backingLabel(boundReference, role === "W" ? "white" : "black");
    return withBrand(legacyName, boundReference.brand);
  };
  // User-initiated view choices (new/cancel/submit). A slow resume landing
  // must not override a choice made while its load was still in flight.
  const creatingChoiceRef = useRef(0);
  const userSetCreating = useCallback((next: "material" | "backing" | null) => {
    creatingChoiceRef.current += 1;
    setCreating(next);
  }, []);
  const resetMaterialForm = useCallback(() => {
    preserveEditOnReturnRef.current = false;
    pendingStepScrollRef.current = null;
    setReconfiguring(false);
    setForm(initialForm);
    setMaterialTypeChoice("");
    setCustomMaterialType("");
    setBackingSelection({ W: "", K: "" });
  }, []);
  const startAnother = useCallback(() => {
    if (!backing) resetMaterialForm();
    userSetCreating(backing ? "backing" : "material");
  }, [backing, resetMaterialForm, userSetCreating]);
  const reconfigureBackings = () => {
    const nextForm = { ...initialForm, name: materialName, brand: archiveIdentity?.brand ?? dataset?.brand ?? "",
      material_type: archiveIdentity?.material_type ?? dataset?.material_type ?? "" };
    setReconfiguring(true);
    setForm(nextForm);
    setMaterialTypeChoice(materialTypeChoiceFor(nextForm.material_type));
    setCustomMaterialType(isMaterialTypePreset(nextForm.material_type) ? "" : nextForm.material_type);
    setBackingSelection(boundBackingSelection(backingMaterials, materialWorkflow?.backing_materials, boundReference));
    userSetCreating("material");
  };
  // Keep "resume" distinct from starting a new capture. Going home while
  // filling out a form still returns to that form without clearing it.
  const captureTask = backing ? "backing" : "material";
  const canResume = !!dataset && creating !== captureTask;
  const startLocked = selectionLocked || fit.running;
  useEffect(() => {
    onResumeChange?.(canResume ? {
      task: captureTask, name: materialName, count: progress.count, total: progress.total,
      startAnother: startLocked ? null : startAnother,
    } : null);
  }, [canResume, captureTask, materialName, progress.count, progress.total, startLocked, startAnother, onResumeChange]);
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
  }, [liveCaptureRequest, userSetCreating]);

  const openBacking = async (material: LuminaBoxBackingMaterial) => {
    const id = material.active_dataset_id ?? material.dataset_id;
    if (!id) return;
    const loaded = await capture.loadDataset(id, { material_symbol: material.role, backing: material.role === "W" ? "K" : "W", sample_role: "coated" });
    if (loaded) userSetCreating(null);
  };

  const [backingFormKey, setBackingFormKey] = useState(0);
  const finishBackingSetup = () => {
    userSetCreating(null);
    setBackingFormKey((key) => key + 1);
    setReferenceAttempt((value) => value + 1);
  };

  const createBacking = async (payload: LuminaBoxBackingMaterialRequest) => {
    const created = await capture.createDataset(payload, () => createLuminaBoxBackingMaterialDataset(payload));
    if (created) finishBackingSetup();
  };
  const createPair = async (payload: LuminaBoxBlackWhitePairRequest) => {
    const created = await capture.createDataset(payload.white, () => createLuminaBoxBlackWhitePair(payload));
    if (created) finishBackingSetup();
  };

  const missingFields = [
    !form.name.trim() && t("lumina_box_material_name"),
    !backingSelection.W && t("lumina_box_backing_white"),
    !backingSelection.K && t("lumina_box_backing_black"),
  ].filter(Boolean);

  const create = async (event: FormEvent) => {
    event.preventDefault();
    if (selectionLocked || missingFields.length || referenceLoading || referenceError) return;
    const payload = { name: form.name.trim(), brand: form.brand.trim(), material_type: form.material_type.trim() };
    const created = await capture.createDataset(payload, () => createLuminaBoxMaterialDataset({ ...payload,
      white_backing_id: backingSelection.W, black_backing_id: backingSelection.K }));
    if (created) {
      userSetCreating(null);
      resetMaterialForm();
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
  const hasFreshResult = complete && !!fit.result && fit.result.status !== "not_converged" && !stale;
  const oppositeMaterial = backingWorkflow ? backingMaterials.find((item) => item.material_id === backingWorkflow.opposite_material_id) : undefined;
  const activeBackingMaterial = backingWorkflow ? backingMaterials.find((item) => item.material_id === backingWorkflow.backing_material_id) : undefined;
  const backingReadyForThisCapture = !stale && activeBackingMaterial?.status === "ready"
    && activeBackingMaterial.dataset_id === dataset?.dataset_id && activeBackingMaterial.dataset_revision === dataset?.revision;
  const awaitingOpposite = fit.result?.status === "awaiting_opposite" && !backingReadyForThisCapture;
  const hasBackingPair = (["W", "K"] as const).every((role) => backingMaterials.some((item) => item.role === role && item.status === "ready"));
  const effectiveFormMode = formMode === "material" && referencesLoaded && !hasBackingPair
    ? "backing"
    : formMode;
  const needsPartner = !!backingWorkflow && oppositeMaterial?.status !== "ready";
  // Title and steps follow the content actually on screen (open form or the
  // loaded dataset's kind), not merely the task page that was entered.
  const backingTask = effectiveFormMode === "backing" || (!effectiveFormMode && !!backingWorkflow);
  const showCaptureSteps = !backingTask;
  const captureStep: 1 | 2 | 3 | 4 = !dataset || effectiveFormMode ? 1 : !complete ? 2 : hasFreshResult ? 4 : 3;
  // The furthest stage this capture has genuinely reached. Step buttons only
  // ever point at stages up to here, so prerequisites cannot be bypassed.
  const furthestStep: 1 | 2 | 3 | 4 = !dataset ? 1 : hasFreshResult ? 4 : complete ? 3 : 2;
  // Going back to an earlier stage only changes the view: it never creates a
  // new dataset, reruns calculation, or saves. Step 1 reopens the original
  // form; a visit left by step navigation restores its unconfirmed edits,
  // while the explicit 修改填写信息 entry and 取消 re-prefill from the capture.
  const scrollToStepArea = useCallback((step: 2 | 3 | 4) => {
    const selector = step === 4 ? '[data-testid="box-material-result"]'
      : step === 3 ? '[data-testid="box-material-calculate"]'
        : '[data-testid="box-material-measurements"]';
    panelRef.current?.querySelector(selector)?.scrollIntoView?.({ block: "nearest" });
  }, []);
  const navigateToStep = (step: 1 | 2 | 3 | 4) => {
    if (step === 1) {
      if (effectiveFormMode === "material") return;
      if (reconfiguring && preserveEditOnReturnRef.current) {
        preserveEditOnReturnRef.current = false;
        userSetCreating("material");
        return;
      }
      reconfigureBackings();
      return;
    }
    pendingStepScrollRef.current = step;
    if (effectiveFormMode) {
      if (effectiveFormMode === "material") preserveEditOnReturnRef.current = true;
      userSetCreating(null);
      return;
    }
    // Already in the capture view: scroll after the next paint so the chosen
    // area (readings, calculation, or save) is actually in view, instead of
    // snapping back to the top of the panel.
    const scheduled = typeof window !== "undefined" ? window.requestAnimationFrame?.(() => {
      if (pendingStepScrollRef.current === step) {
        pendingStepScrollRef.current = null;
        scrollToStepArea(step);
      }
    }) : undefined;
    if (scheduled === undefined) {
      pendingStepScrollRef.current = null;
      scrollToStepArea(step);
    }
  };
  // Leaving the edit form for steps 2-4 renders the capture view first; the
  // pending scroll runs after that render (next paint) so it lands on the
  // requested area rather than the form's old scroll position.
  useEffect(() => {
    if (effectiveFormMode || !dataset) return;
    const step = pendingStepScrollRef.current;
    if (!step) return;
    pendingStepScrollRef.current = null;
    let frame = 0;
    if (typeof window !== "undefined" && window.requestAnimationFrame) {
      frame = window.requestAnimationFrame(() => scrollToStepArea(step));
    } else {
      scrollToStepArea(step);
    }
    return () => { if (frame && typeof window !== "undefined") window.cancelAnimationFrame(frame); };
  }, [effectiveFormMode, dataset, scrollToStepArea]);
  // Once a form has been shown it stays mounted (hidden) when the other task
  // or a capture takes over, so half-filled inputs survive task round trips.
  const [backingFormShown, setBackingFormShown] = useState(false);
  const [materialFormShown, setMaterialFormShown] = useState(false);
  useEffect(() => { if (effectiveFormMode === "backing") setBackingFormShown(true); }, [effectiveFormMode]);
  useEffect(() => { if (effectiveFormMode === "material") setMaterialFormShown(true); }, [effectiveFormMode]);

  useEffect(() => { setCompatSaved(null); setCompatError(null); setCompatMissing([]); setSaveReport(null); }, [dataset?.dataset_id, dataset?.revision, symbol]);

  // A late save or combined-save continuation belongs to the readings
  // present when the action started, even if a new USB frame arrives.
  const saveContext = JSON.stringify([dataset?.dataset_id, dataset?.revision, symbol]);
  const currentSaveContext = useRef(saveContext);
  useEffect(() => {
    currentSaveContext.current = saveContext;
    return () => { currentSaveContext.current = ""; };
  }, [saveContext]);
  useEffect(() => {
    if (panelRef.current) panelRef.current.scrollTop = 0;
  }, [effectiveFormMode, dataset?.dataset_id, taskEntry]);
  useEffect(() => {
    if (!revealResult.current || !resultRef.current || fit.busy || bothSaveBusy || compatBusy) return;
    if (!hasFreshResult && !fit.error && !stale && fit.run?.status !== "failed" && fit.result?.status !== "not_converged") return;
    revealResult.current = false;
    if (!resultRef.current.closest("[inert]") && !capture.hasUnsavedManual) {
      resultRef.current.scrollIntoView?.({ block: "nearest" });
    }
  }, [fit.busy, fit.error, fit.result, fit.run?.status, hasFreshResult, stale, capture.hasUnsavedManual, bothSaveBusy, compatBusy, saveReport, compatError, compatSaved, fit.saved]);
  useEffect(() => {
    if (!capture.contextBlocked) setConfirmDiscardPending(false);
  }, [capture.contextBlocked]);

  const runCompatSave = async (): Promise<boolean> => {
    if (!dataset || compatBusy) return false;
    setCompatBusy(true);
    setCompatError(null);
    setCompatMissing([]);
    try {
      const saved = await generateLuminaBoxCompatArchive(dataset.dataset_id);
      if (currentSaveContext.current !== saveContext) return false;
      setCompatSaved(saved);
      return true;
    } catch (cause: unknown) {
      if (currentSaveContext.current !== saveContext) return false;
      setCompatMissing(compatMissingReadings(cause));
      setCompatError(t(backedGradientErrorKey(cause, "lumina_box_material_compat_failed")));
      return false;
    } finally {
      setCompatBusy(false);
    }
  };

  const createCompatArchive = () => { revealResult.current = true; setSaveReport(null); void runCompatSave(); };

  const saveMetadata = { name: materialName, brand: archiveIdentity?.brand ?? dataset?.brand ?? "",
    material_type: archiveIdentity?.material_type ?? dataset?.material_type ?? "", notes: dataset?.notes ?? "" };
  const saveBusy = selectionLocked || fit.running;

  const saveHighPrecision = () => { revealResult.current = true; setSaveReport(null); void fit.save(saveMetadata); };

  const saveBothArchives = async () => {
    if (!dataset || saveBusy) return;
    setSaveReport(null);
    revealResult.current = true;
    setBothSaveBusy(true);
    try {
      const high = fit.saved ? true : await fit.save(saveMetadata);
      if (currentSaveContext.current !== saveContext) return;
      const universal = compatSaved ? true : await runCompatSave();
      if (currentSaveContext.current === saveContext) setSaveReport({ high, universal });
    } finally {
      setBothSaveBusy(false);
    }
  };

  return <motion.section ref={panelRef}
    className={resolvePanelSurfaceClass(workspace.mode)}
    data-testid="lumina-box-material-panel"
    initial={{ opacity: 0, y: 20 }}
    animate={{ opacity: 1, y: 0 }}
    transition={{ duration: 0.3, ease: "easeOut" }}
  >
    <div className="mx-auto flex w-full max-w-6xl flex-col gap-4 pb-6 text-slate-900 dark:text-slate-100">
      <section className={`${cardClass} flex min-w-0 flex-col gap-4 p-3.5 sm:p-5`}>
        <header className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-[15px] font-semibold">{t(backingTask ? "lumina_box_home_backing_title" : "lumina_box_home_new_material_title")}</h2>
          {showCaptureSteps ? <LuminaBoxCaptureSteps currentStep={captureStep} onNavigate={navigateToStep}
            reachableStep={furthestStep} navigationDisabled={selectionLocked || fit.running} /> : null}
        </header>
        <div className={effectiveFormMode || !dataset ? "hidden" : `${cardDividerClass} flex flex-wrap items-center justify-between gap-3 pt-3`} data-testid="box-material-toolbar">
          {dataset && !effectiveFormMode ? <>
            <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
              <h3 className="break-all text-sm font-semibold">{backing ? dataset.name : materialName}</h3>
              {backingTask ? <Button size="sm" variant="ghost" leadingIcon={<PlusIcon className="h-4 w-4" />}
                label={t("lumina_box_backing_new_profile")}
                disabled={startLocked} onClick={startAnother} /> : null}
            </div>
            {!backing ? <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2 text-sm" data-testid="box-material-bound-backings">
              {materialWorkflow?.backing_materials || boundReference ? (["W", "K"] as const).map((role) =>
                <div key={role} className="flex min-w-0 items-baseline gap-1.5" data-testid={`box-material-backing-${role}`}>
                  <span className="shrink-0 text-slate-500 dark:text-slate-400">
                    {t(role === "W" ? "lumina_box_material_white_backing" : "lumina_box_material_black_backing")}
                  </span>
                  <span className="min-w-0 [overflow-wrap:anywhere]">{backingIdentity(role)}</span>
                </div>
              ) : <p className="text-slate-600 dark:text-slate-300">{t(referenceLoading ? "lumina_box_material_loading" : "lumina_box_material_bound_backing_unavailable")}</p>}
              <Button size="sm" variant="secondary" label={t("lumina_box_reconfigure_backing")} disabled={selectionLocked} onClick={reconfigureBackings} />
            </div> : null}
            {backingWorkflow ? <div className="[overflow-wrap:anywhere] text-sm text-slate-600 dark:text-slate-300">
              <p>{t(symbol === "W" ? "lumina_box_sample_black_material" : "lumina_box_sample_white_material")}{lang === "zh" ? "：" : ": "}
                {oppositeMaterial ? withBrand(oppositeMaterial.name, oppositeMaterial.brand) : backingWorkflow.opposite_name}</p>
            </div> : null}
            <LuminaBoxConnectionStatus status={capture.serial.status} onConnect={capture.connect}
              onDisconnect={() => void capture.serial.disconnect()} disabled={!getLuminaBoxSerialApi() || locked} />
          </> : null}
        </div>
        {dataset && !effectiveFormMode && !getLuminaBoxSerialApi() ? <StatusBanner tone="info">{t("lumina_box_serial_unsupported")}</StatusBanner> : null}
        {effectiveFormMode && dataset && capture.serial.status !== "disconnected" ? <StatusBanner tone="info" action={
          <Button size="sm" label={t("lumina_box_serial_disconnect")} disabled={capture.serial.status === "disconnecting"}
            onClick={() => void capture.serial.disconnect()} />
        }>{t("lumina_box_material_live_setup").replace("{name}", materialName)}</StatusBanner> : null}
        {effectiveFormMode && dataset && capture.hasUnsavedManual ? <StatusBanner tone="warning" action={
          <Button size="sm" label={t("lumina_box_material_resume_action")} onClick={() => userSetCreating(null)} />
        }>{t("lumina_box_material_resume_draft").replace("{name}", materialName)}</StatusBanner> : null}
        {((effectiveFormMode && !referencesLoaded && referenceLoading) || capture.datasetBusy === "load") && showLoadingHint ? <p role="status">{t("lumina_box_material_loading")}</p> : null}
        {effectiveFormMode === "backing" && referencesLoaded && !hasBackingPair && !referenceError ? (
          <LuminaBoxFirstTimeGuide />
        ) : null}
        {referencesLoaded && (effectiveFormMode === "backing" || backingFormShown) ? <div hidden={effectiveFormMode !== "backing"} inert={effectiveFormMode !== "backing"}>
          <LuminaBoxBackingSetup key={backingFormKey} materials={backingMaterials} locked={selectionLocked || referenceLoading || referenceError}
            busy={capture.datasetBusy === "create"} onStart={createBacking} onStartPair={createPair}
            onCancel={dataset ? () => userSetCreating(null) : undefined} />
        </div> : null}
        {hasBackingPair && (effectiveFormMode === "material" || materialFormShown) ? <div hidden={effectiveFormMode !== "material"} inert={effectiveFormMode !== "material"}>
          <form className={`${cardDividerClass} space-y-4 pt-4`} onSubmit={(event) => void create(event)} data-testid="box-material-create-form">
            <div className="grid min-w-0 gap-5 min-[840px]:grid-cols-[1.15fr_1fr]">
              <div className="min-w-0 space-y-3">
                <h3 className="text-sm font-semibold">{t(reconfiguring ? "lumina_box_reconfigure_backing" : "lumina_box_material_new")}</h3>
                {reconfiguring ? <p className="text-sm text-slate-600 dark:text-slate-300">{t("lumina_box_material_reconfigure_hint")}</p> : null}
                <div className="grid gap-4 sm:grid-cols-2">
                  {(["name", "brand"] as const).map((field) => <label key={field} className={`flex min-w-0 flex-col gap-1.5 ${workstationFieldLabelClass}`}>{t(`lumina_box_material_${field}`)}
                    <input className={boxMaterialInputClass} required={field === "name"} maxLength={200} value={form[field]} disabled={locked} onChange={(event) => setForm({ ...form, [field]: event.target.value })} />
                  </label>)}
                  <div className={materialTypeChoice === CUSTOM_MATERIAL_TYPE_OPTION ? "min-w-0" : "min-w-0 sm:col-span-2"}>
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
                  </div>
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
              </div>
              <div className="panel-divider min-w-0 space-y-3 border-t pt-4 min-[840px]:border-t-0 min-[840px]:border-l min-[840px]:pt-0 min-[840px]:pl-5">
                <div className="flex items-center gap-1.5">
                  <h3 className="text-sm font-semibold">{t("lumina_box_material_backing_pair")}</h3>
                  <HelpDot title={t("lumina_box_material_backing_pair")} description={t("lumina_box_material_backings_help")} />
                </div>
                <div className="grid gap-4">
                  {(["W", "K"] as const).map((role) => <Dropdown key={role} label={t(role === "W" ? "lumina_box_backing_white" : "lumina_box_backing_black")}
                    value={backingSelection[role]} disabled={locked || referenceLoading || referenceError} placeholder={t("lumina_box_backing_select")}
                    options={backingMaterials.filter((item) => item.role === role && item.status === "ready").map((item) => ({ value: item.material_id,
                      label: [item.name, item.brand, item.material_type].filter(Boolean).join(" · "),
                      leading: <span aria-hidden="true" className={`h-4 w-4 rounded border border-slate-400/60 ${role === "W" ? "bg-[var(--color-white)]" : "bg-black"}`} /> }))}
                    onChange={(id) => setBackingSelection((selected) => ({ ...selected, [role]: id }))} />)}
                </div>
              </div>
            </div>
            <div className={`${cardDividerClass} flex flex-wrap items-center justify-end gap-3 pt-4`}>
              <p className="mr-auto text-sm text-slate-600 dark:text-slate-300" role="status">
                {missingFields.length ? t("lumina_box_required_fields").replace("{fields}", missingFields.join(lang === "zh" ? "、" : ", ")) : t("lumina_box_material_total_thickness")}
              </p>
              {dataset ? <Button label={t("lumina_box_material_cancel")} disabled={locked} onClick={() => {
                preserveEditOnReturnRef.current = false;
                userSetCreating(null);
              }} /> : null}
              <Button type="submit" variant="primary" label={t("lumina_box_material_start_capture")} loading={capture.datasetBusy === "create"}
                disabled={selectionLocked || referenceLoading || referenceError || !!missingFields.length} />
            </div>
          </form>
        </div> : null}
        {capture.error && !capture.failedPending.length ? <StatusBanner tone="error">{capture.error}</StatusBanner> : null}
        {capture.serial.issue && ["connection_failed", "connection_lost", "operation_timeout", "wrong_device", "device_not_functioning", "no_response"].includes(capture.serial.issue)
          ? <><StatusBanner tone="error">
            <div className="space-y-3">
              <p className="font-medium">{t(`lumina_box_serial_${capture.serial.issue}`)}</p>
              {dataset && capture.serial.issue === "wrong_device" && capture.serial.status === "disconnected" ? (
                <Button size="sm" label={t("lumina_box_serial_new_batch")} disabled={locked}
                  onClick={capture.connectNewBatch} />
              ) : null}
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
        {capture.serial.issue === "delivery_overflow" || capture.serial.issue === "device_restarted"
          ? <StatusBanner tone="warning">{t(`lumina_box_serial_${capture.serial.issue}`)}</StatusBanner> : null}
        {capture.serial.issue === "storage_unavailable" && capture.storageAvailable && !capture.pending.length
          ? <StatusBanner tone="warning">{t("lumina_box_serial_storage_unavailable")}</StatusBanner> : null}
        {!capture.storageAvailable ? <StatusBanner tone="error">{t("lumina_box_material_storage_failed")}</StatusBanner> : null}
        {!capture.savingCount && (capture.pending.length > 0 || capture.serial.pendingCount > 0) ? <StatusBanner role="alert"
          tone={capture.failedPending.length ? "error" : "warning"} title={t("lumina_box_bg_pending_title")}>
          {failedSamples.length > 0 ? <p className="font-medium" data-testid="box-material-failed-samples">
            {failedSamples.join(lang === "zh" ? "、" : ", ")}
          </p> : null}
          <p>{t("lumina_box_bg_pending_description")}</p>
          <div ref={pendingActions} className="mt-1 flex scroll-mt-32 flex-wrap items-center gap-2">
          {capture.failedPending.length && !confirmDiscardPending ? <Button size="sm" label={t("lumina_box_material_retry")} disabled={capture.savingCount > 0}
            onClick={() => { for (const item of capture.failedPending) void capture.retry(item.key); }} /> : null}
          {!capture.failedPending.length && !confirmDiscardPending && capture.serial.status === "connected"
            ? <Button size="sm" label={t("lumina_box_serial_replay")} onClick={capture.serial.replay} /> : null}
          {confirmDiscardPending ? <>
            <p>{t("lumina_box_bg_discard_confirm")}</p>
            <div className="flex flex-wrap gap-2"><Button size="sm" tone="danger" label={t("lumina_box_bg_discard_confirm_button")}
              disabled={capture.savingCount > 0} onClick={() => { capture.discardPending(); setConfirmDiscardPending(false); }} />
              <Button size="sm" variant="secondary" label={t("lumina_box_bg_cancel")} onClick={() => setConfirmDiscardPending(false)} /></div>
          </> : <Button size="sm" variant="ghost" tone="danger" label={t("lumina_box_bg_discard")} disabled={capture.savingCount > 0}
            onClick={() => setConfirmDiscardPending(true)} />}</div>
        </StatusBanner> : null}
        {dataset && !formMode ? <>
          <LuminaBoxProgressBar current={progress.count} total={progress.total} />
          <LuminaBoxMaterialCapture key={dataset.dataset_id} capture={capture} readings={progress} reference={false}>
            <div className={`${cardDividerClass} flex flex-col gap-2 pt-3`} data-testid="box-material-calculate">
              {capture.savingCount > 0 ? <div className="flex min-h-4 items-center text-xs" role="status">
                {t("lumina_box_material_saving")}
              </div> : capture.storageAvailable && progress.count > 0 && !capture.contextBlocked && !capture.hasUnsavedManual ? (
                <span role="status" className="flex items-center gap-1.5 text-xs text-slate-600 dark:text-slate-300">
                  <CheckCircleIcon aria-hidden="true" className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
                  {t("lumina_box_progress_auto_saved")}
                </span>
              ) : null}
              <Button label={t(backingReadyForThisCapture || (hasFreshResult && !awaitingOpposite)
                ? "lumina_box_material_regenerate"
                : needsPartner ? oppositeMaterial?.status === "measured" ? "lumina_box_pair_generate" : "lumina_box_save_bw_readings"
                : fit.run ? "lumina_box_material_regenerate" : "lumina_box_material_generate")}
                variant={hasFreshResult ? "secondary" : "primary"} loading={fit.busy === "start" || fit.running}
                disabled={!complete || saveBusy || (!backing && !boundReferenceId)} onClick={() => {
                  revealResult.current = true;
                  setSaveReport(null);
                  void fit.start();
                }} />
            </div>
          </LuminaBoxMaterialCapture>
        </> : null}
      </section>
      {dataset && !formMode && (fit.run || fit.error) ? <section ref={resultRef} aria-live="polite" className={`${cardClass} scroll-mb-3 space-y-4 p-4 sm:p-5`} data-testid="box-material-result">
        {fit.error && !saveReport ? <StatusBanner tone="error">{fit.error}</StatusBanner> : null}
        {fit.running ? <div className="space-y-2" role="status"><p className="text-sm">{t("lumina_box_material_generating")} · {Math.round((fit.run?.progress ?? 0) * 100)}%</p>
          <progress className="h-2 w-full accent-blue-500" value={fit.run?.progress ?? 0} max={1} /></div> : null}
        {fit.run?.status === "failed" || fit.result?.status === "not_converged" ? <StatusBanner tone="error">{t("lumina_box_material_fit_failed")}</StatusBanner> : null}
        {stale ? <StatusBanner tone="info">{t("lumina_box_material_updated")}</StatusBanner> : null}
        {hasFreshResult ? backing ? <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="font-medium">{awaitingOpposite
            ? t("lumina_box_backing_awaiting").replace("{name}", oppositeMaterial?.name ?? backingWorkflow?.opposite_name ?? "")
            : t("lumina_box_backing_saved")}</p>
          {awaitingOpposite ? <Button variant="primary" leadingIcon={<ArrowRightIcon className="h-4 w-4" />} label={t(symbol === "W" ? "lumina_box_continue_black" : "lumina_box_continue_white")} disabled={selectionLocked || !(oppositeMaterial?.active_dataset_id || oppositeMaterial?.dataset_id)}
            onClick={() => oppositeMaterial && void openBacking(oppositeMaterial)} /> : hasBackingPair ?
            <Button variant="primary" disabled={selectionLocked || referenceLoading} label={t("lumina_box_material_continue_new")}
              onClick={() => userSetCreating("material")} /> : null}
          {awaitingOpposite && !referenceLoading && !referenceError && !(oppositeMaterial?.active_dataset_id || oppositeMaterial?.dataset_id)
            ? <StatusBanner tone="warning" action={<Button size="sm" label={t("lumina_box_material_retry")} onClick={() => setReferenceAttempt((value) => value + 1)} />}>
              {t("lumina_box_material_continue_missing")}
            </StatusBanner> : null}
          {!compatSaved ? <Button variant="secondary" label={t("lumina_box_material_compat_generate")}
            loading={compatBusy && !bothSaveBusy} disabled={saveBusy} data-testid="box-material-save-universal"
            onClick={() => createCompatArchive()} /> : null}
        </div>
          : <div className="flex flex-wrap items-center gap-3">
            <div className="flex min-w-0 flex-[1_1_17rem] items-center gap-4">
              {previewRgb?.length === 3 ? <div className="h-14 w-14 shrink-0 rounded-[10px] border border-[var(--surface-card-outline)]" aria-hidden="true" style={{ backgroundColor: `rgb(${previewRgb.map((value) => Math.max(0, Math.min(255, Math.round(value)))).join(",")})` }} /> : null}
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <h3 className="break-all text-sm font-semibold">{materialName}</h3>
                  <HelpDot title={t("lumina_box_capture_step_save")} description={t("lumina_box_material_profile_help")} />
                </div>
                {!saveReport ? <p className="mt-1 text-sm text-slate-600 dark:text-slate-300">
                  {fit.saved ? <span>{t("lumina_box_material_saved")}</span> : !compatSaved ? t("lumina_box_material_ready") : null}
                  {compatSaved ? <span className="block">{t("lumina_box_material_compat_saved")}</span> : null}
                </p> : null}
              </div>
            </div>
            <div className="flex flex-wrap gap-2">
              {!fit.saved ? <Button variant="primary" label={t("lumina_box_material_save_high_precision")} loading={fit.busy === "save" && !bothSaveBusy} disabled={saveBusy}
                data-testid="box-material-save-high-precision" onClick={() => saveHighPrecision()} /> : null}
              {!compatSaved ? <Button variant="secondary" label={t("lumina_box_material_compat_generate")}
                loading={compatBusy && !bothSaveBusy} disabled={saveBusy} data-testid="box-material-save-universal"
                onClick={() => createCompatArchive()} /> : null}
              {!fit.saved && !compatSaved ? <Button variant="secondary" label={t("lumina_box_material_save_both")}
                loading={bothSaveBusy} disabled={saveBusy} data-testid="box-material-save-both"
                onClick={() => void saveBothArchives()} /> : null}
              {(fit.saved || compatSaved) && (!saveReport || (saveReport.high && saveReport.universal)) && hasBackingPair ?
                <Button variant="ghost" label={t("lumina_box_material_next")} disabled={saveBusy}
                  onClick={startAnother} /> : null}
            </div>
            {saveReport ? <div className="w-full" data-testid="box-material-save-report"><StatusBanner tone={saveReport.high && saveReport.universal ? "success" : saveReport.high || saveReport.universal ? "warning" : "error"}>
              <div className="space-y-1">
                <p><span>{t(saveReport.high ? "lumina_box_material_saved" : "lumina_box_material_save_high_failed")}</span>{" · "}<span>{t(saveReport.universal ? "lumina_box_material_save_universal_done" : "lumina_box_material_save_universal_failed")}</span>{lang === "zh" ? "。" : "."}</p>
                {!saveReport.high && fit.error ? <p>{fit.error}</p> : null}
                {!saveReport.universal && compatError ? <p>{compatError}</p> : null}
              </div>
            </StatusBanner></div> : null}
          </div> : null}
        {backing && compatSaved && hasFreshResult ? <StatusBanner tone="success">{t("lumina_box_material_compat_saved")}</StatusBanner> : null}
        {compatError && (!saveReport || compatMissing.length > 0) ? <div><StatusBanner tone="error">
          <span>{compatError}</span>
          {compatMissing.length ? <span className="mt-1 block" data-testid="box-material-compat-missing">
            {t("lumina_box_remaining_count").replace("{count}", String(compatMissing.length))} · {compatMissing.map((item) => item.thickness === "bare"
              ? t(item.backing === "W" ? "lumina_box_material_bare_white" : "lumina_box_material_bare_black")
              : `${t(item.backing === "W" ? "lumina_box_material_white_backing" : "lumina_box_material_black_backing")} · ${item.thickness} mm`).join(lang === "zh" ? "、" : ", ")}
          </span> : null}
        </StatusBanner></div> : null}
      </section> : null}
    </div>
  </motion.section>;
}
