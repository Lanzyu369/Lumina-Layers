import { useI18n } from "../i18n/context";

export default function LuminaBoxProgressBar({ current, total, label }: {
  current: number;
  total: number;
  label?: string;
}) {
  const { t } = useI18n();
  const percentage = total > 0 ? (current / total) * 100 : 0;

  return (
    <div className="flex items-center gap-3" data-testid="lumina-box-progress-bar">
      <div className="flex shrink-0 items-center gap-2 text-xs">
        <span className="font-medium text-slate-700 dark:text-slate-300">
          {label || t("lumina_box_progress_bar_label")}
        </span>
        <span className="tabular-nums text-slate-600 dark:text-slate-400">
          {current} / {total}
        </span>
      </div>
      <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-200 dark:bg-slate-700">
        <div
          className="h-full rounded-full bg-blue-500 transition-[width] duration-300 ease-out"
          style={{ width: `${percentage}%` }}
          role="progressbar"
          aria-valuenow={current}
          aria-valuemin={0}
          aria-valuemax={total}
          aria-label={`${label || t("lumina_box_progress_bar_label")}: ${current} / ${total}`}
        />
      </div>
    </div>
  );
}
