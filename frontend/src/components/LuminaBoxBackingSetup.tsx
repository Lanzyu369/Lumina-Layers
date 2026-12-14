import { useState } from "react";
import type { LuminaBoxBackingMaterial, LuminaBoxBackingMaterialRequest, LuminaBoxBlackWhitePairRequest } from "../api/luminaBoxMaterials";
import { useI18n } from "../i18n/context";
import { boxMaterialInputClass } from "./LuminaBoxMaterialCapture";
import Button from "./ui/Button";
import Dropdown from "./ui/Dropdown";
import { cardDividerClass, wellClass, workstationFieldLabelClass } from "./ui/panelPrimitives";

const emptyIdentity = { name: "", brand: "", material_type: "" };

export default function LuminaBoxBackingSetup({ materials, locked, busy, onStart, onStartPair, onCancel }: {
  materials: LuminaBoxBackingMaterial[];
  locked: boolean;
  busy: boolean;
  onStart: (payload: LuminaBoxBackingMaterialRequest) => Promise<void>;
  onStartPair: (payload: LuminaBoxBlackWhitePairRequest) => Promise<void>;
  onCancel?: () => void;
}) {
  const { t, lang } = useI18n();
  const ready = materials.filter((item) => item.status === "ready");
  const [creationMode, setCreationMode] = useState<"pair" | "single">(ready.length ? "single" : "pair");
  const paired = !ready.length || creationMode === "pair";
  const [white, setWhite] = useState(emptyIdentity);
  const [black, setBlack] = useState(emptyIdentity);
  const [role, setRole] = useState<"W" | "K">(ready.some((item) => item.role === "K") || !ready.length ? "W" : "K");
  const [opposite, setOpposite] = useState("");
  const identity = role === "W" ? white : black;
  const available = ready.filter((item) => item.role !== role);
  const validOpposite = available.some((item) => item.material_id === opposite);
  const oppositeLabel = t(role === "W" ? "lumina_box_sample_black_material" : "lumina_box_sample_white_material");
  const missingFields = paired
    ? [!white.name.trim() && t("lumina_box_pair_white_name"), !black.name.trim() && t("lumina_box_pair_black_name")]
    : [!identity.name.trim() && t("lumina_box_material_name"), !validOpposite && oppositeLabel];
  const missing = missingFields.filter(Boolean);
  const canCopy = !!((white.brand.trim() && !black.brand.trim()) || (white.material_type.trim() && !black.material_type.trim()));
  const fields = (value: typeof emptyIdentity, change: (value: typeof emptyIdentity) => void) =>
    <div className="grid gap-3 sm:grid-cols-[1.4fr_1fr_1fr]">
      {(["name", "brand", "material_type"] as const).map((field) => <label key={field} className={`flex min-w-0 flex-col gap-1.5 ${workstationFieldLabelClass}`}>
        {t(`lumina_box_material_${field}`)}
        <input className={boxMaterialInputClass} required={field === "name"} maxLength={200} value={value[field]} disabled={locked}
          onChange={(event) => change({ ...value, [field]: event.target.value })} />
      </label>)}
    </div>;
  return <form className="space-y-3" data-testid="box-backing-create-form" onSubmit={(event) => {
    event.preventDefault();
    if (locked || busy || missing.length) return;
    if (paired) {
      void onStartPair({ white, black });
    } else void onStart({ ...identity, role, opposite_material_id: opposite });
  }}>
    {ready.length > 0 ? <Dropdown label={t("lumina_box_bw_creation_mode")} value={creationMode} disabled={locked || busy}
      options={[{ value: "pair", label: t("lumina_box_bw_create_pair") }, { value: "single", label: t("lumina_box_bw_create_single") }]}
      onChange={(value) => setCreationMode(value as "pair" | "single")} /> : null}
    {paired ? <>
      <div role="group" aria-label={t("lumina_box_white_material")} className={`${cardDividerClass} space-y-2.5 pt-3`}>
        <h4 className="flex min-h-8 items-center gap-2 text-sm font-semibold">
          <span aria-hidden="true" className="h-4 w-4 rounded border border-slate-400/60 bg-[var(--color-white)]" />{t("lumina_box_white_material")}
        </h4>
        {fields(white, setWhite)}
      </div>
      <div role="group" aria-label={t("lumina_box_black_material")} className={`${cardDividerClass} space-y-2.5 pt-3`}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h4 className="flex items-center gap-2 text-sm font-semibold">
            <span aria-hidden="true" className="h-4 w-4 rounded border border-slate-400/60 bg-black" />{t("lumina_box_black_material")}
          </h4>
          <Button label={t("lumina_box_pair_copy")} variant="ghost" size="sm" disabled={locked || !canCopy}
            onClick={() => setBlack({ ...black, brand: black.brand.trim() ? black.brand : white.brand,
              material_type: black.material_type.trim() ? black.material_type : white.material_type })} />
        </div>
        {fields(black, setBlack)}
      </div>
    </> : <>
      <div className="grid gap-3 sm:grid-cols-2">
        <Dropdown label={t("lumina_box_backing_role")} value={role} disabled={locked}
          options={[{ value: "W", label: t("lumina_box_white_material") }, { value: "K", label: t("lumina_box_black_material") }]}
          onChange={(value) => { setRole(value as "W" | "K"); setOpposite(""); }} />
        <Dropdown label={oppositeLabel}
          value={validOpposite ? opposite : ""} disabled={locked || !available.length} placeholder={t("lumina_box_backing_select")}
          options={available.map((item) => ({ value: item.material_id,
            label: [item.name, item.brand, item.material_type].filter(Boolean).join(" · ") }))}
          onChange={setOpposite} />
      </div>
      {fields(identity, role === "W" ? setWhite : setBlack)}
    </>}
    <div className={`${wellClass} space-y-1.5 p-3 text-sm`}>
      <h4 className="font-medium">{t("lumina_box_required_samples")}</h4>
      {(paired || role === "W") && <p>{t("lumina_box_backing_white_samples")}</p>}
      {(paired || role === "K") && <p>{t("lumina_box_backing_black_samples")}</p>}
    </div>
    <div className="flex flex-wrap items-center justify-end gap-3">
      <p className="mr-auto text-sm text-slate-600 dark:text-slate-300" role="status">
        {!paired && !available.length ? t("lumina_box_backing_no_opposite") : missing.length
          ? t("lumina_box_required_fields").replace("{fields}", missing.join(lang === "zh" ? "、" : ", ")) : t("lumina_box_material_total_thickness")}
      </p>
      {onCancel ? <Button label={t("lumina_box_material_cancel")} disabled={locked || busy} onClick={onCancel} /> : null}
      <Button type="submit" variant="primary" label={t(paired ? "lumina_box_pair_start_white" : "lumina_box_material_start_capture")} loading={busy}
        disabled={locked || !!missing.length} />
    </div>
  </form>;
}
