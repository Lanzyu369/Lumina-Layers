import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { CheckIcon, CursorArrowRaysIcon, PencilSquareIcon } from "@heroicons/react/24/outline";
import { BACKED_GRADIENT_THICKNESSES } from "../api/luminaBoxBackedGradient";
import type { LuminaBoxMaterialDataset } from "../api/luminaBoxMaterials";
import type { useLuminaBoxBackedGradient } from "../hooks/useLuminaBoxBackedGradient";
import { useI18n } from "../i18n/context";
import { relativeXyzPercentToRgb } from "../utils/colorUtils";
import { backedGradientManualXYZ, type materialReadings, type BackedGradientTarget } from "../utils/luminaBoxBackedGradientCapture";
import Button from "./ui/Button";
import DisclosureSummary from "./ui/DisclosureSummary";
import { cardDividerClass, wellClass, workstationInputClass } from "./ui/panelPrimitives";

type Capture = ReturnType<typeof useLuminaBoxBackedGradient>;
/** Box material inputs share the exact field shell of the Dropdown trigger
 *  (height, background, hover/focus border and ring, disabled treatment) so
 *  a dropdown and its adjacent text input — e.g. material type + custom
 *  material — line up as one row. `leading-6` matches the dropdown's text
 *  line so the text sits at the same vertical centre; the placeholder tint
 *  matches the dropdown placeholder. */
export const boxMaterialInputClass = `${workstationInputClass} leading-6 placeholder:text-slate-400 dark:placeholder:text-slate-500`;

type Readings = ReturnType<typeof materialReadings>;
type Slot = Readings["slots"][number];

export default function LuminaBoxMaterialCapture({ capture, readings, reference, children }: {
  capture: Capture; readings: Readings; reference: boolean; children?: ReactNode;
}) {
  const { t, lang } = useI18n();
  const [manualOpen, setManualOpen] = useState(capture.hasUnsavedManual);
  const [pasteError, setPasteError] = useState(false);
  const firstInput = useRef<HTMLInputElement>(null);
  const manualToggle = useRef<HTMLDivElement>(null);
  const editor = useRef<HTMLDivElement>(null);
  const cells = useRef(new Map<string, HTMLButtonElement>());
  const locked = capture.contextBlocked || !!capture.datasetBusy || !!capture.recordBusy;
  const target = capture.draft.target;
  const workflow = (capture.dataset as LuminaBoxMaterialDataset | null)?.workflow;
  const backingRole = workflow?.kind === "backing_material" ? workflow.material_symbol : undefined;
  const columns = backingRole ? [backingRole === "W" ? "K" : "W"] as const : ["W", "K"] as const;
  const record = capture.inspectedRecord;
  const { slots, selected, missing } = readings;
  const firstMissing = missing[0];
  const nextAfterSave = readings.nextMissing(capture.inspectedSlot);
  const showManual = manualOpen || capture.hasUnsavedManual;
  const nextToShow = showManual || (workflow?.kind === "material" && !record) || firstMissing?.slot === capture.inspectedSlot ? nextAfterSave : firstMissing;

  const sampleLabel = (sample: BackedGradientTarget, thickness: number, separator = " · ") =>
    sample.sample_role === "bare_backing"
      ? t(sample.backing === "W" ? "lumina_box_material_bare_white" : "lumina_box_material_bare_black")
      : `${t(sample.backing === "W" ? "lumina_box_material_white_backing" : "lumina_box_material_black_backing")}${separator}${thickness.toFixed(2)} mm`;
  const selectedLabel = sampleLabel(target, Number(capture.draft.manualThickness));
  const formatTime = (time: string) => new Date(time).toLocaleString(lang === "zh" ? "zh-CN" : "en-US");

  useEffect(() => {
    if (manualOpen && !editor.current?.closest("[inert]")) firstInput.current?.focus();
  }, [manualOpen]);
  useEffect(() => {
    setPasteError(false);
  }, [manualOpen, capture.inspectedSlot]);

  const select = (entry: Slot, locate = false) => {
    if (!capture.selectSlot(entry.target, entry.thickness)) return;
    if (showManual) requestAnimationFrame(() => firstInput.current?.focus());
    else if (locate) cells.current.get(entry.slot)?.focus();
    else if (editor.current && editor.current.getBoundingClientRect().top >= window.innerHeight - 100) {
      editor.current.scrollIntoView?.({ block: "nearest" });
    }
  };

  // Move keyboard focus without changing the backing armed for USB capture.
  const moveFocus = (event: KeyboardEvent<HTMLButtonElement>, entry: Slot) => {
    const row = entry.target.sample_role === "bare_backing" ? BACKED_GRADIENT_THICKNESSES.length
      : BACKED_GRADIENT_THICKNESSES.findIndex((mm) => mm === entry.thickness);
    const col = entry.target.backing === columns[0] ? 0 : 1;
    let nextRow = row, nextCol = col;
    switch (event.key) {
      case "ArrowUp": nextRow--; break;
      case "ArrowDown": nextRow++; break;
      case "ArrowRight": nextCol++; break;
      case "ArrowLeft": nextCol--; break;
      default: return;
    }
    event.preventDefault();
    if (nextCol < 0 || nextCol >= columns.length) return;
    const adjacent = nextRow === BACKED_GRADIENT_THICKNESSES.length
      ? slots.filter((item) => item.target.sample_role === "bare_backing")[nextCol]
      : slots.find((item) => item.thickness === BACKED_GRADIENT_THICKNESSES[nextRow] && item.target.backing === columns[nextCol]);
    if (adjacent) cells.current.get(adjacent.slot)?.focus();
  };

  const save = async (advance: boolean) => {
    if (locked || pasteError || !capture.manualValid) return;
    await capture.saveManual(() => {
      if (!editor.current || editor.current.closest("[inert]")) return;
      if (advance && nextAfterSave) select(nextAfterSave);
      else requestAnimationFrame(() => firstInput.current?.focus());
    });
  };

  const cell = (entry: Slot) => {
    const { slot, target: next, thickness } = entry;
    const reading = selected.get(slot);
    const label = sampleLabel(next, thickness, " ");
    const isSelected = capture.inspectedSlot === slot;
    const rgb = reading ? relativeXyzPercentToRgb(reading.reflectance_percent_xyz) : null;
    return <button type="button" key={slot} disabled={locked} aria-label={label} aria-pressed={isSelected}
      aria-description={reading ? t("lumina_box_cell_measured_badge") : t("lumina_box_material_unmeasured")}
      ref={(node) => { if (node) cells.current.set(slot, node); else cells.current.delete(slot); }}
      onKeyDown={(event) => moveFocus(event, entry)}
      className={`flex min-h-10 w-full items-center gap-1.5 rounded-lg border px-2 py-1.5 text-left transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-blue-500 disabled:cursor-wait sm:gap-2 sm:px-3 ${isSelected
        ? "border-blue-500 bg-blue-500/10" : "border-transparent bg-[var(--surface-well)] hover:border-[var(--surface-card-outline)] hover:bg-[var(--nav-chip-hover)]"}`}
      onClick={() => select(entry)} data-testid={`box-material-cell-${slot}`}>
      {reading && rgb ? <>
        <span className="h-6 w-6 shrink-0 rounded-md border border-slate-900/15 dark:border-white/20"
          style={{ backgroundColor: `rgb(${rgb.join(", ")})` }} aria-hidden="true" data-testid={`box-material-swatch-${slot}`} />
        <span className={`hidden min-w-0 flex-1 flex-wrap gap-x-1.5 font-mono text-xs tabular-nums ${backingRole ? "@min-[23rem]:flex" : "@min-[36rem]:flex"}`}>
          {reading.reflectance_percent_xyz.map((value, axis) =>
            <span className="break-all" key={axis}>{["X", "Y", "Z"][axis]} {value.toFixed(2)}</span>)}
        </span>
        <CheckIcon strokeWidth={2.5} aria-hidden="true" className="ml-auto h-4 w-4 shrink-0 text-emerald-700 dark:text-emerald-400" />
      </> : <span className="text-xs text-slate-500 dark:text-slate-400">{t("lumina_box_material_unmeasured")}</span>}
      {isSelected && !reading ? <span aria-hidden="true" className="ml-auto h-2 w-2 shrink-0 rounded-full bg-blue-500" /> : null}
    </button>;
  };

  const paste = (event: React.ClipboardEvent<HTMLInputElement>) => {
    const text = event.clipboardData.getData("text").trim();
    if (!text || !/[\s,，]/.test(text)) return;
    event.preventDefault();
    const parts = text.split(/\s*[,，]\s*|\s+/);
    const values = backedGradientManualXYZ(parts);
    if (!values || parts.some((part) => !/^(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(part))) {
      setPasteError(true);
      return;
    }
    setPasteError(false);
    capture.updateDraft({ manualXYZ: [String(values[0]), String(values[1]), String(values[2])] });
  };

  return <div className="grid min-w-0 items-start gap-4 min-[840px]:grid-cols-[minmax(0,1fr)_minmax(19rem,34%)] lg:gap-6" data-testid="box-material-capture">
    <div className="@container min-w-0">
      <table className="w-full table-fixed border-separate border-spacing-x-1 border-spacing-y-1 text-sm" data-testid="box-material-measurements">
        <thead><tr><th scope="col" className="w-[4.5rem] pb-1 text-left text-xs font-medium text-slate-500 sm:w-24 dark:text-slate-400">{t("lumina_box_material_thickness")}</th>
          {columns.map((backing) => {
            const group = slots.filter((item) => item.target.backing === backing && item.target.sample_role === "coated");
            return <th key={backing} scope="col" className="px-1 pb-1 text-left font-medium sm:px-2">
              <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <span className={`h-3.5 w-3.5 shrink-0 rounded border border-slate-400/60 ${backing === "W" ? "bg-white" : "bg-black"}`} aria-hidden="true" />
                {t(reference || backingRole
                  ? backing === "W" ? "lumina_box_material_black_on_white" : "lumina_box_material_white_on_black"
                  : backing === "W" ? "lumina_box_material_white_backing" : "lumina_box_material_black_backing")}
                <span className="ml-auto text-xs tabular-nums text-slate-500 dark:text-slate-400">{group.filter(({ slot }) => selected.get(slot)).length} / {group.length}</span>
              </span>
            </th>;
          })}
        </tr></thead>
        <tbody>{BACKED_GRADIENT_THICKNESSES.map((thickness) => <tr key={thickness}>
          <th scope="row" className="text-left text-xs font-medium tabular-nums sm:text-sm">{`${thickness.toFixed(2)}\u00a0mm`}</th>
          {columns.map((backing) => <td key={backing}>{cell(slots.find((item) => item.thickness === thickness && item.target.backing === backing)!)}</td>)}
        </tr>)}</tbody>
      </table>
      {reference || backingRole ? <div className={`${cardDividerClass} mt-2 grid gap-2 px-1 pt-3`}>
        {slots.filter((item) => item.target.sample_role === "bare_backing").map((item) => <div key={item.slot} className="flex items-center gap-3">
          <span className="w-28 shrink-0 text-sm font-medium sm:w-40">{sampleLabel(item.target, 0)}</span>{cell(item)}
        </div>)}
      </div> : null}
      <p className="mt-2 px-1 text-xs text-slate-500 dark:text-slate-400">{t("lumina_box_material_total_thickness")}</p>
    </div>
    <div ref={editor} className={`${wellClass} flex min-w-0 flex-col gap-3 p-3.5 sm:p-4`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-xs font-medium text-slate-500 dark:text-slate-400">{t("lumina_box_material_current_sample")}</h3>
          <p className="mt-1 text-[15px] font-semibold tabular-nums" aria-live="polite" data-testid="box-material-current-sample">{selectedLabel}</p>
        </div>
        <div ref={manualToggle}>
          <Button variant="secondary" size="sm" disabled={locked || capture.hasUnsavedManual}
            leadingIcon={<PencilSquareIcon className="h-4 w-4" />}
            label={t(showManual ? "lumina_box_material_close_entry" : "lumina_box_material_manual_entry")}
            onClick={() => setManualOpen(!showManual)} />
        </div>
      </div>
      {!showManual && target.sample_role === "coated" ? <div className="space-y-1.5">
        <div className="flex h-3 overflow-hidden rounded border border-[var(--surface-card-outline)]" aria-hidden="true">
          <span className="border-r border-slate-400 bg-slate-400 dark:bg-slate-500" style={{ width: `${Number(capture.draft.manualThickness) / 3 * 100}%` }} />
          <span className={target.backing === "W" ? "flex-1 bg-[var(--color-white)]" : "flex-1 bg-black"} />
        </div>
        <p className="flex flex-wrap justify-between gap-x-1 text-xs tabular-nums text-slate-600 dark:text-slate-300">
          <span>{t("lumina_box_material_thickness")} {`${capture.draft.manualThickness} mm`}</span>
          <span>{t(target.backing === "W" ? "lumina_box_material_white_backing" : "lumina_box_material_black_backing")} {`${(3 - Number(capture.draft.manualThickness)).toFixed(2)} mm`}</span>
        </p>
      </div> : null}
      {showManual ? <form className="space-y-2" onSubmit={(event) => { event.preventDefault(); void save(false); }}
        onKeyDown={(event) => {
          if (event.key === "Escape" && !capture.hasUnsavedManual) {
            setManualOpen(false);
            manualToggle.current?.querySelector("button")?.focus();
          }
        }}>
        <div className="flex items-center gap-1.5 text-xs font-medium">
          {t("lumina_box_stack_reflection_xyz")}
        </div>
        <div className="grid grid-cols-3 gap-1.5">{["X", "Y", "Z"].map((axis, index) => <label key={axis} className="min-w-0 space-y-1 text-xs font-medium">{axis}
          <input className={`${boxMaterialInputClass} px-2 tabular-nums`} type="number" min={0} step="any" required value={capture.draft.manualXYZ[index]}
            ref={index === 0 ? firstInput : undefined} onPaste={paste}
            aria-label={axis} disabled={locked} onChange={(event) => {
              setPasteError(false);
              const values = [...capture.draft.manualXYZ] as [string, string, string];
              values[index] = event.target.value;
              capture.updateDraft({ manualXYZ: values });
            }} />
        </label>)}</div>
        <p role="status" className="text-xs leading-5 text-slate-600 dark:text-slate-300">
          {t(capture.failedPending.length ? "lumina_box_material_retry_hint"
            : pasteError ? "lumina_box_material_invalid_paste" : !capture.hasUnsavedManual ? "lumina_box_material_paste_xyz"
            : capture.manualValid ? "lumina_box_material_unsaved" : "lumina_box_material_incomplete_xyz")}
        </p>
        <div className="flex flex-wrap gap-1.5">
          {nextAfterSave ? <Button size="sm" variant="primary" label={t("lumina_box_material_save_next")}
            disabled={!capture.manualValid || locked || pasteError} onClick={() => void save(true)} /> : null}
          <Button type="submit" variant={nextAfterSave ? "secondary" : "primary"} size="sm" label={t("lumina_box_material_save_reading")}
            disabled={!capture.manualValid || locked || pasteError} />
          {capture.hasUnsavedManual ? <Button size="sm" variant="ghost" label={t("lumina_box_material_cancel_entry")} disabled={locked}
            onClick={() => { capture.discardManual(); setPasteError(false); firstInput.current?.focus(); }} /> : null}
        </div>
      </form> : <p className="text-xs leading-5 text-slate-600 dark:text-slate-300">
        {t(target.sample_role === "bare_backing" ? "lumina_box_material_bare_hint"
          : backingRole ? "lumina_box_material_single_hint" : "lumina_box_material_capture_hint")}
      </p>}
      {record ? <div className={`${cardDividerClass} space-y-2 pt-3`}>
        <div className="flex items-center gap-2.5">
          <div className="h-10 w-10 shrink-0 rounded-lg border border-slate-900/15 dark:border-white/20"
            style={{ backgroundColor: `rgb(${relativeXyzPercentToRgb(record.reflectance_percent_xyz).join(", ")})` }}
            aria-hidden="true" data-testid="box-material-inspected-swatch" />
          <div className="min-w-0">
            <p className="text-xs text-slate-500 dark:text-slate-400">{t("lumina_box_material_saved_reading")}</p>
            <p className="mt-1 flex flex-wrap gap-x-2 break-all font-mono text-xs tabular-nums">
              {record.reflectance_percent_xyz.map((value, index) => <span key={index}>{["X", "Y", "Z"][index]} {value.toFixed(2)}</span>)}
            </p>
          </div>
        </div>
        <p className="text-xs text-slate-500 dark:text-slate-400">{formatTime(record.received_at)}</p>
        {capture.slotRecords.length > 1 ? <details key={capture.inspectedSlot}>
          <DisclosureSummary className="text-sm font-medium">{t("lumina_box_material_reading_history")} ({capture.slotRecords.length})</DisclosureSummary>
          <p className="mt-2 text-xs text-slate-500 dark:text-slate-400">{t("lumina_box_material_history_hint")}</p>
          <div className="mt-2 max-h-48 space-y-1 overflow-y-auto">{capture.slotRecords.map((item) => {
            const active = item.record_id === selected.get(capture.inspectedSlot)?.record_id;
            return <button key={item.record_id} type="button" aria-pressed={active} disabled={locked || capture.hasUnsavedManual || active}
              className="ghost-control w-full rounded-lg p-2 text-left text-xs" onClick={() => void capture.chooseCapture(item)}>
              {formatTime(item.received_at)}{active ? ` · ${t("lumina_box_material_selected")}` : ""}
              <span className="mt-1 block break-all font-mono">{item.reflectance_percent_xyz.map((value) => value.toFixed(2)).join(" / ")}</span>
            </button>;
          })}</div>
        </details> : null}
      </div> : null}
      {firstMissing ? <div className={`${cardDividerClass} space-y-2 pt-3`}>
        <p className="text-xs leading-5 text-slate-600 dark:text-slate-300" data-testid="box-material-remaining-hint">
          {nextToShow
            ? t("lumina_box_remaining_with_next").replace("{count}", String(missing.length)).replace("{slot}", sampleLabel(nextToShow.target, nextToShow.thickness))
            : t("lumina_box_remaining_count").replace("{count}", String(missing.length))}
        </p>
        {nextToShow && record && !capture.hasUnsavedManual ? <Button size="sm" disabled={locked}
          leadingIcon={<CursorArrowRaysIcon className="h-4 w-4" />} label={t("lumina_box_material_find_next")} onClick={() => select(nextToShow, true)} /> : null}
      </div> : null}
      {children}
    </div>
  </div>;
}
