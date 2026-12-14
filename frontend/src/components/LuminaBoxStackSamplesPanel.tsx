import { motion } from "framer-motion";
import { useRef, useState } from "react";
import { getLuminaBoxSerialApi } from "../api/luminaBoxSerial";
import { useLuminaBoxStackSamples } from "../hooks/useLuminaBoxStackSamples";
import { useWorkspaceMode } from "../hooks/useWorkspaceMode";
import { useI18n } from "../i18n/context";
import LuminaBoxConnectionDiagnostics from "./LuminaBoxConnectionDiagnostics";
import LuminaBoxStackRecipe from "./LuminaBoxStackRecipe";
import LuminaBoxStackRecords from "./LuminaBoxStackRecords";
import { MeasuredReadout } from "./LuminaBoxStackReadings";
import Button from "./ui/Button";
import DisclosureSummary from "./ui/DisclosureSummary";
import Dropdown from "./ui/Dropdown";
import HelpDot from "./ui/HelpDot";
import {
  cardClass, cardDividerClass, resolvePanelSurfaceClass, StatusBanner, wellClass, workstationFieldLabelClass, workstationInputClass,
} from "./ui/panelPrimitives";

const labelClass = `flex min-w-0 flex-col gap-1.5 ${workstationFieldLabelClass}`;
const dateText = (value: string, language: "zh" | "en") =>
  new Date(value).toLocaleString(language === "zh" ? "zh-CN" : "en-US");

export default function LuminaBoxStackSamplesPanel() {
  const { t, lang } = useI18n();
  const workspace = useWorkspaceMode();
  const capture = useLuminaBoxStackSamples();
  const serialSupported = getLuminaBoxSerialApi() !== null;
  const locked = capture.savingCount > 0;
  const input = useRef<HTMLInputElement>(null);
  const [undo, setUndo] = useState<string[]>([]);
  const changeRecipe = (next: string) => {
    if (locked || next === capture.draft.recipe) return;
    setUndo((history) => [...history.slice(-34), capture.draft.recipe]);
    capture.updateDraft("recipe", next);
  };
  const focusRecipe = () => {
    input.current?.focus({ preventScroll: true });
    input.current?.scrollIntoView?.({ block: "center" });
  };
  const referenceOptions = capture.referenceMaterials.map((item) => ({ value: item.directory_name, label: item.material_name }));
  const selectedReference = capture.draft.referenceDirectoryName;
  if (selectedReference && !referenceOptions.some((item) => item.value === selectedReference)) {
    referenceOptions.push({ value: selectedReference, label: selectedReference });
  }
  const serialStatusKey = !serialSupported ? "lumina_box_stack_no_serial"
    : capture.serial.status === "disconnected" ? "lumina_box_stack_serial_disconnected"
      : capture.serial.status === "connected" ? "lumina_box_stack_serial_connected"
        : `lumina_box_serial_${capture.serial.status}`;
  const serialIssue = capture.serial.issue === "invalid_recipe" || capture.serial.issue === "unsupported_mode"
    ? null : capture.serial.issue === "storage_unavailable"
      ? capture.captureError || !capture.storageAvailable ? null : t("lumina_box_stack_storage_failed")
      : capture.serial.issue ? t(`lumina_box_serial_${capture.serial.issue}`) : null;

  return (
    <motion.section
      className={resolvePanelSurfaceClass(workspace.mode)}
      data-testid="lumina-box-stack-samples-panel"
      initial={{ opacity: 0, y: 20 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.3, ease: "easeOut" }}
    >
      <div className="mx-auto flex w-full max-w-6xl flex-col gap-4 pb-6 text-slate-900 dark:text-slate-100">
        <div className="grid items-start gap-4 min-[920px]:grid-cols-[minmax(0,1.4fr)_minmax(21rem,1fr)]">
          <section className={`${cardClass} flex min-w-0 flex-col gap-4 p-3.5 sm:p-5`}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-[15px] font-semibold">{t("lumina_box_stack_title")}</h2>
              <span className="text-xs text-slate-500 dark:text-slate-400">{t("lumina_box_stack_fixed_thickness")}</span>
            </div>
            <LuminaBoxStackRecipe value={capture.draft.recipe} locked={locked} input={input} onChange={changeRecipe}
              canUndo={undo.length > 0} onUndo={() => {
                const previous = undo.at(-1);
                if (previous === undefined || locked) return;
                capture.updateDraft("recipe", previous);
                setUndo((history) => history.slice(0, -1));
                input.current?.focus();
              }} />
            <details className={`${cardDividerClass} pt-4`}>
              <DisclosureSummary className="text-sm font-medium">{t("lumina_box_stack_metadata")}</DisclosureSummary>
              <div className="mt-4 grid gap-4 sm:grid-cols-2">
                <label className={labelClass}>{t("lumina_box_stack_name")}
                  <input className={workstationInputClass} value={capture.draft.sampleName} maxLength={200} disabled={locked}
                    onChange={(event) => capture.updateDraft("sampleName", event.target.value)} data-testid="lumina-box-stack-name" />
                </label>
                <label className={labelClass}>{t("lumina_box_stack_batch")}
                  <input className={workstationInputClass} value={capture.draft.materialBatch} maxLength={500} disabled={locked}
                    onChange={(event) => capture.updateDraft("materialBatch", event.target.value)} data-testid="lumina-box-stack-batch" />
                </label>
                <label className={`${labelClass} sm:col-span-2`}>{t("lumina_box_stack_notes")}
                  <textarea className={workstationInputClass} rows={2} value={capture.draft.notes} maxLength={4000} disabled={locked}
                    onChange={(event) => capture.updateDraft("notes", event.target.value)} data-testid="lumina-box-stack-notes" />
                </label>
                <div data-testid="lumina-box-stack-reference">
                  <Dropdown label={t("lumina_box_stack_reference")} value={selectedReference} disabled={locked}
                    options={[{ value: "", label: t("lumina_box_stack_reference_auto") }, ...referenceOptions]}
                    onChange={(value) => capture.updateDraft("referenceDirectoryName", value)} />
                </div>
                <div className={labelClass}>
                  <span>{t("lumina_box_stack_backing_context")}</span>
                  <span className="py-2 font-mono text-sm">{capture.backingText.join(" / ")}</span>
                </div>
              </div>
            </details>

            <div className={`${cardDividerClass} flex flex-col gap-3 pt-4`}>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="min-w-0 flex-1 basis-56">
                  <div className="flex items-center gap-1.5 text-sm font-semibold">{t("lumina_box_serial_title")}
                    <HelpDot title={t("lumina_box_serial_title")} description={t("lumina_box_stack_serial_hint")} />
                  </div>
                  <p className="mt-1 text-xs text-slate-500 dark:text-slate-400" role="status" aria-live="polite" data-testid="lumina-box-stack-serial-status">
                    {t(serialStatusKey)}
                  </p>
                </div>
                <div className="flex flex-wrap gap-2">
                  {capture.serial.status === "disconnected" ? <Button variant="primary" label={t("lumina_box_serial_connect")}
                    onClick={capture.connect} disabled={!serialSupported || !capture.validRecipe || locked} data-testid="lumina-box-stack-connect" />
                    : <Button label={t("lumina_box_serial_disconnect")} variant="secondary"
                      onClick={() => void capture.serial.disconnect()} disabled={capture.serial.status === "disconnecting"} data-testid="lumina-box-stack-disconnect" />}
                  {capture.serial.pendingCount > 0 && capture.serial.mode === "reliable" ? <Button label={t("lumina_box_serial_replay")} variant="secondary"
                    onClick={capture.serial.replay} disabled={capture.serial.status !== "connected" || locked}
                    data-testid="lumina-box-stack-replay" /> : null}
                </div>
              </div>
              {serialIssue ? <StatusBanner tone="warning" data-testid="lumina-box-stack-serial-issue" action={
                capture.serial.issue === "wrong_device" && capture.serial.status === "disconnected" ? (
                  <Button size="sm" label={t("lumina_box_serial_new_batch")} onClick={capture.connectNewBatch}
                    disabled={locked || !capture.validRecipe || !!capture.pendingCaptures.length || capture.serial.pendingCount > 0} />
                ) : null
              }>{serialIssue}</StatusBanner> : null}
              {serialIssue ? <LuminaBoxConnectionDiagnostics snapshot={capture.serial} /> : <details>
                <DisclosureSummary className="text-xs text-slate-500 dark:text-slate-400">{t("lumina_box_stack_diagnostics")}</DisclosureSummary>
                <div className="mt-2"><LuminaBoxConnectionDiagnostics snapshot={capture.serial} /></div>
              </details>}
              {capture.captureIssue ? <StatusBanner tone="warning" data-testid="lumina-box-stack-capture-issue">{t(`lumina_box_stack_${capture.captureIssue}`)}</StatusBanner> : null}
              {!capture.storageAvailable ? <StatusBanner tone="warning" data-testid="lumina-box-stack-storage-error">{t("lumina_box_stack_storage_failed")}</StatusBanner> : null}
              {capture.captureError ? <StatusBanner tone="error" data-testid="lumina-box-stack-save-error">{capture.captureError}</StatusBanner> : null}
              {capture.pendingCaptures.length > 0 ? (
                <StatusBanner tone={locked ? "info" : "warning"} title={t(locked ? "lumina_box_stack_saving" : "lumina_box_stack_pending_title")}
                  data-testid="lumina-box-stack-pending">
                  <p>{t("lumina_box_stack_pending_description")}</p>
                  <ul className="mt-2 space-y-2">
                    {capture.pendingCaptures.map((entry) => entry.request ? <li key={entry.key} className="flex flex-wrap items-center justify-between gap-2">
                      <span className="break-all font-mono text-sm">{entry.request.recipe_top_to_bottom}{" · "}{dateText(entry.receivedAt, lang)}</span>
                      <Button label={t("lumina_box_stack_retry")} variant="secondary" size="sm" disabled={locked}
                        onClick={() => void capture.retryCapture(entry.key)} data-testid={`lumina-box-stack-retry-${entry.request.measurement.measurement_id}`} />
                    </li> : null)}
                  </ul>
                </StatusBanner>
              ) : null}
            </div>
          </section>

          <section className={`${cardClass} flex min-w-0 flex-col gap-4 p-3.5 sm:p-5`} aria-live="polite">
            <h3 className="text-[15px] font-semibold">{t("lumina_box_stack_latest")}</h3>
            {capture.lastSaved ? <MeasuredReadout record={capture.lastSaved} receivedAt={capture.lastSavedReceivedAt} recipe={capture.draft.recipe} />
              : <div className={`${wellClass} px-5 py-10 text-center text-sm leading-6 text-slate-500 dark:text-slate-400`} data-testid="lumina-box-stack-no-reading">
                {t(capture.recordsLoading ? "lumina_box_stack_loading" : capture.recordsError ? "lumina_box_stack_list_failed" : "lumina_box_stack_no_reading")}
              </div>}
          </section>
        </div>
        <LuminaBoxStackRecords capture={capture} onUseRecipe={(recipe) => {
          changeRecipe(recipe);
          focusRecipe();
        }} />
      </div>
    </motion.section>
  );
}
