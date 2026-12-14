import type { LuminaBoxStackSampleRecord } from "../api/luminaBoxStackSamples";
import { useI18n } from "../i18n/context";
import DisclosureSummary from "./ui/DisclosureSummary";
import { wellClass } from "./ui/panelPrimitives";

const mutedClass = "text-sm text-slate-500 dark:text-slate-400";
const dateText = (value: string, language: "zh" | "en") =>
  new Date(value).toLocaleString(language === "zh" ? "zh-CN" : "en-US");

function MeasuredXYZ({ record, scope }: { record: LuminaBoxStackSampleRecord; scope: string }) {
  const { t } = useI18n();
  const transmission = record.device_measurement.mode === "reflect" ? null : record.device_measurement.transmittance_xyz;
  return (
    <div className={scope === "lumina-box-stack" ? `${wellClass} space-y-4 px-4 py-3` : "grid gap-4 md:grid-cols-2"}>
      <div>
        <p className={`${mutedClass} mb-2`}>{t("lumina_box_stack_reflection_xyz")}</p>
        <div className="grid grid-cols-3 gap-2 break-all font-mono text-xs tabular-nums sm:text-sm" data-testid={`${scope}-measured-xyz`}>
          {record.reflectance_percent_xyz.map((value, index) => <span key={index}>{["X", "Y", "Z"][index]} {value.toFixed(4)}</span>)}
        </div>
      </div>
      <div>
        <p className={`${mutedClass} mb-2`}>{t("lumina_box_stack_transmission_xyz")}</p>
        {transmission ? (
          <div className="grid grid-cols-3 gap-2 break-all font-mono text-xs tabular-nums sm:text-sm" data-testid={`${scope}-transmitted-xyz`}>
            {transmission.map((value, index) => <span key={index}>{["X", "Y", "Z"][index]} {value.toFixed(6)}</span>)}
          </div>
        ) : <p className={mutedClass}>{t("lumina_box_stack_transmission_not_measured")}</p>}
      </div>
    </div>
  );
}

export function MeasuredReadout({ record, receivedAt, recipe }: { record: LuminaBoxStackSampleRecord; receivedAt?: string; recipe: string }) {
  const { t, lang } = useI18n();
  const capturedAt = record.received_at ?? receivedAt;
  return (
    <div className="flex flex-col gap-4" data-testid="lumina-box-stack-readout">
      <div className="flex items-center gap-5">
        <div className="h-20 w-20 shrink-0 rounded-[10px] border border-[var(--surface-card-outline)] sm:h-24 sm:w-24" data-testid="lumina-box-stack-color-swatch"
          style={{ backgroundColor: `rgb(${record.display_rgb.join(", ")})` }} />
        <div className="min-w-0">
          <p className={mutedClass}>{t("lumina_box_stack_measured_color")}</p>
          <p className="mt-1 font-mono text-2xl font-semibold tracking-tight" data-testid="lumina-box-stack-measured-hex">{record.display_hex}</p>
          <p className="mt-1 break-all font-mono text-sm" data-testid="lumina-box-stack-saved-recipe">{record.recipe_top_to_bottom}</p>
          {record.sample_name ? <p className="mt-1 break-words text-sm">{record.sample_name}</p> : null}
        </div>
      </div>
      {recipe && record.recipe_top_to_bottom !== recipe ? <p className="text-xs font-medium text-amber-700 dark:text-amber-300">{t("lumina_box_stack_saved_different")}</p> : null}
      <MeasuredXYZ record={record} scope="lumina-box-stack" />
      <p className="text-xs text-slate-500 dark:text-slate-400" data-testid="lumina-box-stack-capture-time">
        {t(capturedAt ? "lumina_box_stack_received_at" : "lumina_box_stack_saved_at")}{" · "}
        {dateText(capturedAt ?? record.created_at, lang)}
      </p>
    </div>
  );
}

export function SavedRecordDetails({ record }: { record: LuminaBoxStackSampleRecord }) {
  const { t, lang } = useI18n();
  return (
    <div className="space-y-4" data-testid="lumina-box-stack-selected-detail">
      <dl className="grid grid-cols-2 gap-x-3 gap-y-2 text-sm sm:grid-cols-3 xl:grid-cols-5">
        <div><dt className={mutedClass}>{t("lumina_box_stack_recipe_short")}</dt><dd className="mt-1 break-all font-mono font-semibold">{record.recipe_top_to_bottom}</dd></div>
        <div><dt className={mutedClass}>{t("lumina_box_stack_measured_color")}</dt><dd className="mt-1 font-mono">{record.display_hex}</dd></div>
        <div><dt className={mutedClass}>{t("lumina_box_stack_batch")}</dt><dd className="mt-1 break-all">{record.material_batch || t("lumina_box_stack_not_provided")}</dd></div>
        <div><dt className={mutedClass}>{t("lumina_box_stack_received_at")}</dt><dd className="mt-1">{record.received_at ? dateText(record.received_at, lang) : "—"}</dd></div>
        <div><dt className={mutedClass}>{t("lumina_box_stack_saved_at")}</dt><dd className="mt-1">{dateText(record.created_at, lang)}</dd></div>
      </dl>
      <p className="text-sm" data-testid="lumina-box-stack-detail-geometry">
        {t("lumina_box_stack_geometry_summary").replace("{layers}", String(record.geometry.upper_layer_count))
          .replace("{upper}", record.geometry.upper_mm.toFixed(2)).replace("{base}", record.geometry.white_base_mm.toFixed(2))}
      </p>
      <MeasuredXYZ record={record} scope="lumina-box-stack-detail" />
      {record.notes ? <p className="whitespace-pre-wrap break-words text-sm">{record.notes}</p> : null}
      <details>
        <DisclosureSummary className="text-sm font-medium">{t("lumina_box_stack_raw_details")}</DisclosureSummary>
        <pre className="mt-3 max-h-72 overflow-auto whitespace-pre-wrap break-all font-mono text-xs" data-testid="lumina-box-stack-raw-record">{JSON.stringify(record, null, 2)}</pre>
      </details>
    </div>
  );
}
