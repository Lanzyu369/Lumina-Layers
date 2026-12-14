import { useI18n } from "../i18n/context";

const stepKeys = [
  "lumina_box_capture_step_info",
  "lumina_box_capture_step_readings",
  "lumina_box_capture_step_calculate",
  "lumina_box_capture_step_save",
] as const;

type CaptureStep = 1 | 2 | 3 | 4;

/** Four-step progress for material capture, driven by the real capture state.
 *  Already-reached completed steps can be buttons so the user can go back
 *  and review earlier stages; upcoming steps stay plain text so earlier
 *  prerequisites cannot be bypassed. 耗材采集四步进度，状态来自真实采集进度；
 *  已到达的步骤可点击回看，未到达的步骤不可绕过。 */
export default function LuminaBoxCaptureSteps({ currentStep, onNavigate, reachableStep, navigationDisabled = false }: {
  currentStep: CaptureStep;
  onNavigate?: (step: CaptureStep) => void;
  reachableStep?: number;
  navigationDisabled?: boolean;
}) {
  const { t } = useI18n();
  const furthest = reachableStep ?? currentStep;
  return (
    <div className="w-full min-w-0 sm:w-auto" data-testid="lumina-box-capture-steps">
      <ol className="grid grid-cols-4 items-start gap-1 sm:flex sm:items-center">
        {stepKeys.map((key, index) => {
          const step = (index + 1) as CaptureStep;
          const state = step < currentStep ? "completed" : step === currentStep ? "current" : "upcoming";
          const stateLabel = t(state === "completed" ? "lumina_box_capture_step_completed"
            : state === "current" ? "lumina_box_capture_step_current" : "lumina_box_capture_step_upcoming");
          const navigable = !!onNavigate && step !== currentStep && step <= furthest;
          const content = (
            <span className="flex flex-col items-center gap-1 sm:flex-row sm:gap-2">
              <span aria-hidden="true" className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-xs font-semibold ${
                state === "completed" ? "bg-blue-100 text-blue-700 dark:bg-blue-500/20 dark:text-blue-300"
                : state === "current" ? "bg-blue-600 text-white"
                : "border border-slate-300 text-slate-500 dark:border-slate-600 dark:text-slate-400"}`}>
                {state === "completed" ? "✓" : step}
              </span>
              <span className={`text-center text-xs leading-4 sm:text-sm ${
                state === "current" ? "font-semibold text-slate-900 dark:text-white"
                : state === "completed" ? "text-slate-600 dark:text-slate-300"
                : "text-slate-500 dark:text-slate-400"}`}>
                {t(key)}
                <span className="sr-only"> {stateLabel}</span>
              </span>
            </span>
          );
          return (
            <li key={key} className="flex min-w-0 items-center justify-center" data-testid={`lumina-box-capture-step-${step}`} data-state={state}
              aria-current={state === "current" ? "step" : undefined}>
              {index > 0 ? <span aria-hidden="true" className={`mx-2 hidden h-px w-6 sm:block lg:w-10 ${step <= currentStep ? "bg-blue-500" : "bg-slate-300 dark:bg-slate-600"}`} /> : null}
              {navigable ? (
                <button type="button" disabled={navigationDisabled}
                  className="rounded-md px-1 py-0.5 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-500 disabled:cursor-not-allowed disabled:opacity-50"
                  onClick={() => onNavigate(step)}>
                  {content}
                </button>
              ) : content}
            </li>
          );
        })}
      </ol>
    </div>
  );
}
