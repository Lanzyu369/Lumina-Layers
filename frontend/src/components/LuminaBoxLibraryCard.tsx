import type { SavedMaterialLibraryItem } from "../api/types";
import { useI18n } from "../i18n/context";
import { useLuminaBoxMaterialNavigation } from "../stores/luminaBoxMaterialNavigation";
import Button from "./ui/Button";
import { cardClass, cardDividerClass } from "./ui/panelPrimitives";

export default function LuminaBoxLibraryCard({ item, selected, busy, onSelect, onEdit, onDelete }: {
  item: SavedMaterialLibraryItem; selected: boolean; busy: boolean;
  onSelect: () => void; onEdit: () => void; onDelete: () => void;
}) {
  const { t, lang } = useI18n();
  const navigation = useLuminaBoxMaterialNavigation();
  const rgb = item.estimated_rgb.map((value) => Math.max(0, Math.min(255, Math.round(value))));
  const dateText = item.updated_at || item.created_at
    ? new Date(item.updated_at || item.created_at!).toLocaleDateString(lang === "zh" ? "zh-CN" : "en-US")
    : "";
  const subtitle = [item.brand, item.material_type].filter(Boolean).join(" · ");

  return <section className={`${cardClass} flex h-full flex-col justify-between gap-3.5 p-4`} data-testid="material-library-item">
    <div className="flex items-start gap-3">
      <input type="checkbox" checked={selected} onChange={onSelect} className="mt-1 h-4 w-4 shrink-0 accent-blue-500"
        aria-label={`${t("lumina_box_material_select")} ${item.material_name}`} data-testid={`material-library-select-${item.directory_name}`} />
      <div
        className="h-12 w-12 shrink-0 rounded-xl border border-black/10 dark:border-white/15"
        aria-hidden="true"
        style={{ backgroundColor: `rgb(${rgb.join(",")})` }}
      />
      <div className="min-w-0 flex-1">
        <h3 className="truncate text-sm font-semibold text-slate-900 dark:text-slate-100">{item.material_name}</h3>
        {subtitle ? <p className="mt-0.5 truncate text-xs text-slate-500 dark:text-slate-400">{subtitle}</p> : null}
        {dateText ? <p className="mt-1 text-[11px] tabular-nums text-slate-400 dark:text-slate-500">{dateText}</p> : null}
      </div>
    </div>
    <div className={`${cardDividerClass} flex flex-col gap-2 pt-3`}>
      <Button
        size="sm"
        variant="secondary"
        className="w-full"
        label={t("lumina_box_view_capture")}
        disabled={busy || !item.capture_dataset_id || !item.material_symbol}
        onClick={() => navigation.resumeCapture(item.capture_dataset_id!, item.material_symbol!, {
          name: item.material_name, brand: item.brand ?? "", material_type: item.material_type ?? "", directoryName: item.directory_name,
        })}
      />
      <div className="grid grid-cols-2 gap-2">
        <Button size="sm" variant="secondary" className="w-full" label={t("mat_gradient_library_edit_btn")} disabled={busy} onClick={onEdit} />
        <Button size="sm" variant="secondary" className="w-full" label={t("mat_gradient_library_delete_btn")} disabled={busy} onClick={onDelete} />
      </div>
    </div>
  </section>;
}
