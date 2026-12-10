import { useI18n } from "../i18n/context";

const stepKeys = [
  "lumina_box_capture_step_info",
  "lumina_box_capture_step_readings",
  "lumina_box_capture_step_calculate",
  "lumina_box_capture_step_save",
] as const;

/** Four-step progress for material capture, driven by the real capture state.
 * 耗材采集四步进度，状态来自真实采集进度，不是装饰。 */
export default function LuminaBoxCaptureSteps({ currentStep }: { currentStep: 1 | 2 | 3 | 4 }) {
  const { t, lang } = useI18n();
  const currentName = t(stepKeys[currentStep - 1]);
  return (
    <div className="space-y-2" data-testid="lumina-box-capture-steps">
      <p className="text-sm font-medium text-slate-700 dark:text-slate-200" role="status">
        {t("lumina_box_capture_current_step").replace("{step}", String(currentStep)).replace("{name}", currentName)}
      </p>
      <ol className="flex flex-wrap items-center gap-y-3" aria-label={t("lumina_box_capture_current_step").replace("{step}", String(currentStep)).replace("{name}", currentName)}>
        {stepKeys.map((key, index) => {
          const step = index + 1;
          const state = step < currentStep ? "completed" : step === currentStep ? "current" : "upcoming";
          const stateLabel = t(state === "completed" ? "lumina_box_capture_step_completed"
            : state === "current" ? "lumina_box_capture_step_current" : "lumina_box_capture_step_upcoming");
          return (
            <li key={key} className="flex items-center" data-testid={`lumina-box-capture-step-${step}`} data-state={state}
              aria-current={state === "current" ? "step" : undefined}>
              {index > 0 ? <span aria-hidden="true" className={`mx-3 h-0.5 w-8 rounded-full sm:w-14 ${step <= currentStep ? "bg-blue-500" : "bg-slate-300 dark:bg-slate-600"}`} /> : null}
              <span className="flex items-center gap-2">
                <span aria-hidden="true" className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-sm font-semibold ${
                  state === "completed" ? "bg-blue-100 text-blue-700 dark:bg-blue-500/20 dark:text-blue-300"
                  : state === "current" ? "bg-blue-600 text-white"
                  : "border border-slate-300 text-slate-400 dark:border-slate-600 dark:text-slate-500"}`}>
                  {state === "completed" ? "✓" : step}
                </span>
                <span className={`whitespace-nowrap text-sm ${state === "current" ? "font-semibold text-slate-900 dark:text-white" : "text-slate-500 dark:text-slate-400"}`}>
                  {t(key)}
                  <span className="ml-1.5 text-xs font-normal">{lang === "zh" ? `（${stateLabel}）` : `(${stateLabel})`}</span>
                </span>
              </span>
            </li>
          );
        })}
      </ol>
    </div>
  );
}
