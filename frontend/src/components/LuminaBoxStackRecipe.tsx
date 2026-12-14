import { useId, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { ArrowUturnLeftIcon, BackspaceIcon } from "@heroicons/react/24/outline";
import { useI18n } from "../i18n/context";
import { isValidStackRecipe, normalizeStackRecipe } from "../utils/luminaBoxStackCapture";
import Button from "./ui/Button";
import HelpDot from "./ui/HelpDot";
import { workstationFieldLabelClass, workstationInputClass } from "./ui/panelPrimitives";

// These are the keys on the layer diagram. Only measured samples use display_rgb.
const layerColors: Record<string, string> = {
  W: "bg-white", R: "bg-red-500", Y: "bg-yellow-400", B: "bg-blue-600",
  C: "bg-cyan-400", M: "bg-fuchsia-500", G: "bg-green-500", K: "bg-black",
};

export default function LuminaBoxStackRecipe({ value, locked, input, onChange, onUndo, canUndo }: {
  value: string;
  locked: boolean;
  input: RefObject<HTMLInputElement | null>;
  onChange: (value: string) => void;
  onUndo: () => void;
  canUndo: boolean;
}) {
  const { t } = useI18n();
  const id = useId();
  const valid = isValidStackRecipe(value);
  const invalidPosition = value.search(/[^WRYBCMGK]/);
  const upper = value.length * .08;
  const [hasSelection, setHasSelection] = useState(false);
  const caret = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (caret.current === null) return;
    input.current?.setSelectionRange(caret.current, caret.current);
    caret.current = null;
    setHasSelection(false);
  }, [input, value]);

  const edit = (letter: string) => {
    const field = input.current;
    if (!field || locked) return;
    let start = field.selectionStart ?? value.length;
    const end = field.selectionEnd ?? start;
    if (!letter && start === end) start = Math.max(start - 1, 0);
    const next = value.slice(0, start) + letter + value.slice(end);
    field.focus({ preventScroll: true });
    if (value === next) {
      field.setSelectionRange(end, end);
      return;
    }
    caret.current = start + letter.length;
    onChange(next);
  };
  const message = !value ? t("lumina_box_stack_empty_recipe") : invalidPosition !== -1
    ? t("lumina_box_stack_bad_layer").replace("{index}", String(invalidPosition + 1)).replace("{value}", value[invalidPosition])
    : t("lumina_box_stack_too_long").replace("{count}", String(value.length - 35));

  return <div className="flex min-w-0 flex-col gap-2.5">
    <div className="flex items-center gap-1.5">
      <label htmlFor={id} className={workstationFieldLabelClass}>{t("lumina_box_stack_recipe_label")}</label>
      <HelpDot title={t("lumina_box_stack_recipe_label")} description={t("lumina_box_stack_recipe_hint")} />
      <span className={`ml-auto shrink-0 text-xs tabular-nums ${value.length > 35 ? "text-red-600 dark:text-red-400" : "text-slate-500 dark:text-slate-400"}`}>{value.length} / 35</span>
    </div>
    <input id={id} ref={input} className={`${workstationInputClass} font-mono tracking-widest`} value={value}
      placeholder={t("lumina_box_stack_recipe_placeholder")} spellCheck={false} autoComplete="off" maxLength={4000}
      disabled={locked} aria-invalid={!!value && !valid} aria-describedby={`${id}-feedback`}
      onSelect={(event) => setHasSelection(event.currentTarget.selectionStart !== event.currentTarget.selectionEnd)}
      onChange={(event) => {
        const raw = event.target.value;
        const normalized = normalizeStackRecipe(raw);
        const position = normalizeStackRecipe(raw.slice(0, event.target.selectionStart ?? raw.length)).length;
        if (normalized !== value) {
          caret.current = position;
          onChange(normalized);
        } else {
          event.target.value = normalized;
          event.target.setSelectionRange(position, position);
        }
      }} data-testid="lumina-box-stack-recipe" />
    <div role="group" aria-label={t("lumina_box_stack_add_layer")} className="grid grid-cols-4 gap-1.5 sm:grid-cols-8" data-testid="lumina-box-stack-letter-legend">
      {Object.entries(layerColors).map(([letter, color]) => <button key={letter} type="button"
        className="action-control flex min-h-11 flex-col items-center justify-center gap-1 rounded-lg px-0.5 py-1.5 text-xs font-medium disabled:cursor-not-allowed"
        onClick={() => edit(letter)} disabled={locked || (value.length >= 35 && !hasSelection)}>
        <span aria-hidden="true" className={`h-3.5 w-3.5 rounded-full border border-slate-400/50 ${color}`} />
        <span>{t(`lumina_box_stack_letter_${letter.toLowerCase()}`)}</span>
      </button>)}
    </div>
    <div className="flex flex-wrap items-center justify-end gap-1">
      <Button variant="ghost" size="sm" label={t("lumina_box_stack_undo")} leadingIcon={<ArrowUturnLeftIcon className="h-4 w-4" />}
        disabled={locked || !canUndo} onClick={onUndo} />
      <Button variant="ghost" size="sm" label={t("lumina_box_stack_backspace")} leadingIcon={<BackspaceIcon className="h-4 w-4" />}
        disabled={locked || !value} onClick={() => edit("")} />
      <Button variant="ghost" size="sm" label={t("lumina_box_stack_clear")} disabled={locked || !value}
        onClick={() => { onChange(""); input.current?.focus(); }} />
    </div>
    <div id={`${id}-feedback`} className="min-h-20" aria-live="polite">
      {valid ? (
        <div className="space-y-2" data-testid="lumina-box-stack-geometry">
          <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
            <span>{t("lumina_box_stack_face")}</span>
            <span>{t("lumina_box_stack_preview")}</span>
            <span>{t("lumina_box_stack_base")}</span>
          </div>
          <div className="flex h-4 overflow-hidden rounded border border-[var(--surface-card-outline)]" aria-hidden="true">
            {Array.from(value, (letter, index) => <span key={index} style={{ width: `${.08 / 3 * 100}%` }}
              className={`shrink-0 border-r border-slate-500/30 ${layerColors[letter]}`} />)}
            <span className={`flex-1 ${layerColors.W}`} />
          </div>
          <div className="flex items-center gap-1.5 text-xs tabular-nums text-slate-600 dark:text-slate-300">
            <span>{t("lumina_box_stack_geometry_summary").replace("{layers}", String(value.length))
              .replace("{upper}", upper.toFixed(2)).replace("{base}", (3 - upper).toFixed(2))}</span>
            <HelpDot title={t("lumina_box_stack_fixed_thickness")} description={t("lumina_box_stack_geometry_hint")} />
          </div>
        </div>
      ) : <p data-testid="lumina-box-stack-recipe-validation" className={`text-sm ${value ? "text-red-700 dark:text-red-300" : "text-slate-500 dark:text-slate-400"}`}>{message}</p>}
    </div>
  </div>;
}
