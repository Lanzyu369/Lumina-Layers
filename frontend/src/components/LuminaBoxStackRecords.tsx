import { Fragment, useEffect, useRef, useState } from "react";
import { ArrowDownTrayIcon, ArrowPathIcon, MagnifyingGlassIcon, TrashIcon } from "@heroicons/react/24/outline";
import type { useLuminaBoxStackSamples } from "../hooks/useLuminaBoxStackSamples";
import { useI18n } from "../i18n/context";
import { SavedRecordDetails } from "./LuminaBoxStackReadings";
import Button from "./ui/Button";
import CloseButton from "./ui/CloseButton";
import { cardClass, cardDividerClass, compactFieldClass, StatusBanner, wellClass } from "./ui/panelPrimitives";

type Capture = ReturnType<typeof useLuminaBoxStackSamples>;

export default function LuminaBoxStackRecords({ capture, onUseRecipe }: {
  capture: Capture;
  onUseRecipe: (recipe: string) => void;
}) {
  const { t, lang } = useI18n();
  const [query, setQuery] = useState("");
  const [confirmId, setConfirmId] = useState("");
  const search = useRef<HTMLInputElement>(null);
  const origin = useRef<HTMLButtonElement | null>(null);
  const detail = useRef<HTMLDivElement>(null);
  const cancel = useRef<HTMLDivElement>(null);
  const { records, selectedRecord, selectedId, recordsLoading, recordAction } = capture;
  const deleting = recordAction === "delete";
  const detailId = selectedRecord?.record_id;
  const needle = query.trim().toLowerCase();
  const filtered = needle ? records.filter((record) =>
    [record.sample_name, record.recipe_top_to_bottom, record.material_batch, record.display_hex]
      .some((value) => value?.toLowerCase().includes(needle))) : records;

  const close = () => {
    if (deleting) return;
    setConfirmId("");
    capture.closeRecord();
    origin.current?.focus();
  };
  const changeQuery = (next: string) => {
    if (deleting) return;
    setQuery(next);
    setConfirmId("");
    if (selectedId) capture.closeRecord();
  };
  const cancelDelete = () => {
    setConfirmId("");
    requestAnimationFrame(() => detail.current?.querySelector<HTMLButtonElement>("[data-tone='danger']")?.focus());
  };
  useEffect(() => {
    if (!detailId || detail.current?.closest("[inert]")) return;
    if (confirmId) cancel.current?.querySelector("button")?.focus();
    else if (document.activeElement === origin.current || document.activeElement === document.body) {
      detail.current?.focus({ preventScroll: true });
    }
    detail.current?.scrollIntoView?.({ block: "nearest" });
  }, [detailId, confirmId]);

  return <section className={`${cardClass} flex min-w-0 flex-col gap-3 p-3.5 sm:p-5`}>
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="min-w-0">
        <h3 className="text-[15px] font-semibold">{t("lumina_box_stack_records")}</h3>
        <p className="mt-1 text-xs text-slate-500 dark:text-slate-400" role="status">
          {recordsLoading && !records.length ? t("lumina_box_stack_loading") : capture.recordsError && !records.length ? null
            : t(needle ? "lumina_box_stack_filtered" : "lumina_box_stack_record_count")
              .replace("{matches}", String(filtered.length)).replace("{count}", String(records.length))}
        </p>
      </div>
      <div className="flex w-full min-w-0 flex-wrap items-center gap-2 sm:w-auto">
        <div className="relative w-full min-w-0 grow sm:w-auto">
          <MagnifyingGlassIcon className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-500" aria-hidden="true" />
          <input type="search" ref={search} className={`${compactFieldClass} min-h-9 py-1 pl-8 pr-2 sm:min-w-64`}
            aria-label={t("lumina_box_stack_search")} placeholder={t("lumina_box_stack_search")} value={query}
            disabled={deleting} onChange={(event) => changeQuery(event.target.value)} />
        </div>
        <Button label={t("lumina_box_stack_refresh")} size="sm" loading={recordsLoading} disabled={deleting}
          leadingIcon={<ArrowPathIcon className="h-4 w-4" />}
          onClick={() => { setConfirmId(""); void capture.refreshRecords(); }} data-testid="lumina-box-stack-refresh" />
        <Button label={t("lumina_box_stack_export")} size="sm" loading={capture.exporting}
          leadingIcon={<ArrowDownTrayIcon className="h-4 w-4" />}
          disabled={!records.length || deleting} onClick={() => void capture.exportRecords()} data-testid="lumina-box-stack-export" />
      </div>
    </div>
    {capture.recordsError ? <StatusBanner tone="error" role="alert" data-testid="lumina-box-stack-record-error">{capture.recordsError}</StatusBanner> : null}
    {!filtered.length ? !recordsLoading && !capture.recordsError ? <div className="flex flex-wrap items-center justify-center gap-3 py-5 text-sm text-slate-500 dark:text-slate-400">
      {t(needle ? "lumina_box_stack_no_matches" : "lumina_box_stack_records_empty")}
      {needle && <Button size="sm" label={t("lumina_box_stack_clear_search")} onClick={() => { changeQuery(""); search.current?.focus(); }} />}
    </div> : null : <div className="sm:max-h-[32rem] sm:overflow-y-auto">
      <table className="w-full table-fixed text-left text-sm" data-testid="lumina-box-stack-records-table">
        <thead className="top-0 z-10 bg-[var(--surface-panel-strong)] text-xs text-slate-600 sm:sticky dark:text-slate-300">
          <tr>
            <th className="px-2 py-2 font-medium">{t("lumina_box_stack_name")}</th>
            <th className="w-0 font-medium sm:w-auto"><span className="hidden p-2 sm:block">{t("lumina_box_stack_recipe_short")}</span></th>
            <th className="w-24 px-2 py-2 font-medium sm:w-36">{t("lumina_box_stack_measured_color")}</th>
            <th className="w-0 font-medium lg:w-48"><span className="hidden p-2 lg:block">{t("lumina_box_stack_saved_at")}</span></th>
            <th className="w-20 px-2 py-2 text-right font-medium">{t("lumina_box_stack_actions")}</th>
          </tr>
        </thead>
        <tbody>{filtered.map((record) => {
          const id = record.record_id;
          const active = selectedId === id;
          const loaded = active && selectedRecord?.record_id === id;
          const savedAt = new Date(record.created_at).toLocaleString(lang === "zh" ? "zh-CN" : "en-US");
          const name = record.sample_name || t("lumina_box_stack_unnamed");
          return <Fragment key={id}>
            <tr data-testid={`lumina-box-stack-record-${id}`} className={`${cardDividerClass} ${active ? "bg-[var(--surface-well)]" : "hover:bg-[var(--surface-well)]"}`}>
              <td className="break-all px-2 py-2.5">
                <div className="font-medium">{name}</div>
                {record.material_batch ? <p className="text-xs text-slate-500 dark:text-slate-400">{record.material_batch}</p> : null}
                <p className="font-mono text-xs sm:hidden">{record.recipe_top_to_bottom}</p>
                <p className="text-xs text-slate-500 lg:hidden dark:text-slate-400">{savedAt}</p>
              </td>
              <td><span className="hidden break-all px-2 py-2.5 font-mono sm:block">{record.recipe_top_to_bottom}</span></td>
              <td className="px-2 py-2.5">
                <span className="flex flex-wrap items-center gap-1.5">
                  <span className="h-5 w-5 shrink-0 rounded-md border border-slate-400/50" style={{ backgroundColor: `rgb(${record.display_rgb.join(", ")})` }} />
                  <span className="font-mono text-xs sm:text-sm">{record.display_hex}</span>
                </span>
              </td>
              <td><span className="hidden px-2 py-2.5 text-xs lg:block">{savedAt}</span></td>
              <td className="px-2 py-2.5 text-right">
                <button type="button" disabled={deleting} aria-expanded={loaded} aria-description={`${name} · ${record.recipe_top_to_bottom} · ${savedAt}`}
                  className="action-control min-h-8 rounded-lg px-3 py-1.5 text-xs font-medium"
                  onClick={(event) => {
                    if (loaded || (active && recordAction === "load")) { close(); return; }
                    origin.current = event.currentTarget;
                    setConfirmId("");
                    void capture.viewRecord(id);
                  }} data-testid={`lumina-box-stack-view-${id}`}>
                  {t(loaded ? "common_close" : "lumina_box_stack_view")}
                </button>
              </td>
            </tr>
            {active && recordAction === "load" ? <tr><td colSpan={5} className="p-3 text-sm" role="status">{t("lumina_box_stack_loading")}</td></tr> : null}
            {loaded ? <tr><td colSpan={5}>
              <div ref={detail} tabIndex={-1} className={`${wellClass} scroll-mt-10 space-y-4 p-3 outline-none sm:p-4`}
                onKeyDown={(event) => {
                  if (event.key !== "Escape" || deleting) return;
                  event.preventDefault();
                  if (confirmId) cancelDelete();
                  else close();
                }}>
                <div className="flex items-start justify-between gap-2">
                  <h4 className="break-all text-sm font-semibold">{t("lumina_box_stack_selected_record")} · {name}</h4>
                  <CloseButton label={t("common_close")} disabled={deleting} onClick={close} />
                </div>
                <SavedRecordDetails record={selectedRecord} />
                {confirmId === id ? <div className="flex flex-wrap items-center justify-end gap-2" ref={cancel}>
                  <p className="mr-auto break-all text-sm" role="alert">{t("lumina_box_stack_confirm_prompt").replace("{name}", name)}</p>
                  <Button label={t("lumina_box_material_cancel")} size="sm" disabled={deleting} onClick={cancelDelete} />
                  <Button label={t("lumina_box_stack_confirm_delete")} tone="danger" size="sm" loading={deleting}
                    onClick={async () => {
                      await capture.deleteSelected();
                      setConfirmId("");
                      if (!origin.current?.isConnected) search.current?.focus();
                    }} data-testid="lumina-box-stack-confirm-delete" />
                </div> : <div className="flex flex-wrap items-center justify-between gap-2">
                  <Button label={t("lumina_box_stack_use_recipe")} size="sm"
                    disabled={!!capture.savingCount || record.recipe_top_to_bottom === capture.draft.recipe}
                    onClick={() => onUseRecipe(selectedRecord.recipe_top_to_bottom)} />
                  <Button label={t("lumina_box_stack_delete_selected")} variant="ghost" tone="danger" size="sm"
                    leadingIcon={<TrashIcon className="h-4 w-4" />} disabled={recordsLoading}
                    onClick={() => setConfirmId(id)} data-testid="lumina-box-stack-delete-selected" />
                </div>}
              </div>
            </td></tr> : null}
          </Fragment>;
        })}</tbody>
      </table>
    </div>}
  </section>;
}
