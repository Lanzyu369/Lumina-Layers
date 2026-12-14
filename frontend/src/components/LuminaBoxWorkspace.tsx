import { useEffect, useRef, useState } from "react";
import { ArrowRightIcon } from "@heroicons/react/24/outline";
import { useI18n } from "../i18n/context";
import { useLuminaBoxBackedGradientSerialStore } from "../stores/luminaBoxBackedGradientSerialStore";
import { useLuminaBoxMaterialNavigation } from "../stores/luminaBoxMaterialNavigation";
import { useLuminaBoxStackSerialStore } from "../stores/luminaBoxStackSerialStore";
import LuminaBoxMaterialPanel, { type BoxCaptureSummary } from "./LuminaBoxMaterialPanel";
import LuminaBoxStackSamplesPanel from "./LuminaBoxStackSamplesPanel";

type WorkspaceView = "home" | "material" | "backing" | "stack";

const viewStores = {
  material: useLuminaBoxBackedGradientSerialStore,
  backing: useLuminaBoxBackedGradientSerialStore,
  stack: useLuminaBoxStackSerialStore,
};

function TaskIcon({ kind }: { kind: "material" | "backing" | "stack" }) {
  if (kind === "material") return (
    /* Filament spool seen from above: top flange with its centre hole, the
       wound filament body below it, and the loose strand leaving the coil.
       Heroicons has no spool glyph, so this stays a plain inline SVG. */
    <svg width="34" height="34" viewBox="0 0 34 34" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" data-icon-kind="material">
      <ellipse cx="15" cy="10" rx="9.5" ry="3.6" />
      <ellipse cx="15" cy="10" rx="3.2" ry="1.3" />
      <path d="M5.5 10v14M24.5 10v14" />
      <path d="M5.5 24Q15 27.8 24.5 24" />
      <path d="M5.5 14.8Q15 17.8 24.5 14.8M5.5 19.4Q15 22.4 24.5 19.4" opacity=".55" />
      <path d="M24.5 18.6C28 19.8 29.6 22.8 28.2 26.4" />
    </svg>
  );
  if (kind === "backing") return (
    /* One white and one black backing plate, offset so both stay visible. */
    <svg width="34" height="34" viewBox="0 0 34 34" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true" data-icon-kind="backing">
      <rect x="12" y="4" width="18" height="22" rx="2.5" fill="#ffffff" />
      <rect x="4" y="9" width="18" height="22" rx="2.5" fill="#111827" />
    </svg>
  );
  return (
    <svg width="34" height="34" viewBox="0 0 34 34" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" aria-hidden="true" data-icon-kind="stack">
      <path d="M17 5l12 6.5-12 6.5L5 11.5 17 5z" />
      <path d="M5 17.5l12 6.5 12-6.5" />
      <path d="M5 23.5l12 6.5 12-6.5" opacity=".55" />
    </svg>
  );
}

/** Task selection first, then one capture page at a time.
 * 先选功能，再进入单个采集页面；已打开的页面保持挂载，返回不会清空进行中的工作。 */
export default function LuminaBoxWorkspace() {
  const { t } = useI18n();
  const captureRequest = useLuminaBoxMaterialNavigation((state) => state.captureRequest);
  const initialRequest = useRef(captureRequest);
  const [view, setView] = useState<WorkspaceView>(initialRequest.current ? "material" : "home");
  // The material/backing task last entered. Home and stack views never change
  // it, so returning home cannot flip the mounted panel's task underneath it.
  const [activeTask, setActiveTask] = useState<"material" | "backing">("material");
  // Incremented on every entry into a task page so the panel re-lands on the
  // right view even when re-entering the same task after going home.
  const [taskEntry, setTaskEntry] = useState(0);
  const [resume, setResume] = useState<BoxCaptureSummary | null>(null);
  const [visited, setVisited] = useState<WorkspaceView[]>(initialRequest.current ? ["material"] : []);
  const [switching, setSwitching] = useState(false);
  const [switchFailed, setSwitchFailed] = useState(false);
  const switchRef = useRef<AbortController | null>(null);
  const backButtonRef = useRef<HTMLButtonElement | null>(null);
  const homeRegionRef = useRef<HTMLElement | null>(null);
  const pendingFocusRef = useRef<WorkspaceView | null>(null);
  useEffect(() => () => { switchRef.current?.abort(); }, []);

  useEffect(() => {
    if (pendingFocusRef.current !== view) return;
    pendingFocusRef.current = null;
    if (view === "home") homeRegionRef.current?.focus();
    else backButtonRef.current?.focus();
  }, [view]);

  // A resume request raised while the workspace is already open goes straight
  // to the capture page; the mounted panel consumes and clears the request
  // itself, so returning home afterwards cannot bounce back here.
  useEffect(() => {
    if (captureRequest && view !== "material") void chooseView("material");
    // chooseView is stable enough for this one-shot navigation guard.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [captureRequest, view]);

  const chooseView = async (next: WorkspaceView) => {
    if (next === view || switchRef.current) return;
    const store = view === "home" ? undefined : viewStores[view];
    if (!store) {
      pendingFocusRef.current = next;
      if (next === "material" || next === "backing") { setActiveTask(next); setTaskEntry((value) => value + 1); }
      setVisited((current) => current.includes(next) ? current : [...current, next]);
      setView(next);
      return;
    }
    const controller = new AbortController();
    switchRef.current = controller;
    setSwitching(true);
    setSwitchFailed(false);
    try {
      await store.getState().disconnect();
      if (controller.signal.aborted) return;
      // A timed-out disconnect can resolve while the physical port remains busy.
      if (store.getState().status !== "disconnected") {
        setSwitchFailed(true);
        return;
      }
      pendingFocusRef.current = next;
      if (next === "material" || next === "backing") { setActiveTask(next); setTaskEntry((value) => value + 1); }
      setVisited((current) => current.includes(next) ? current : [...current, next]);
      setView(next);
    } catch {
      if (!controller.signal.aborted) setSwitchFailed(true);
    } finally {
      if (!controller.signal.aborted) setSwitching(false);
      if (switchRef.current === controller) switchRef.current = null;
    }
  };

  const taskCards: Array<{
    view: Exclude<WorkspaceView, "home">;
    titleKey: string;
    descKey: string;
    testId: string;
  }> = [
    { view: "material", titleKey: "lumina_box_home_new_material_title", descKey: "lumina_box_home_new_material_desc",
      testId: "lumina-box-home-material" },
    { view: "backing", titleKey: "lumina_box_home_backing_title", descKey: "lumina_box_home_backing_desc",
      testId: "lumina-box-home-backing" },
    { view: "stack", titleKey: "lumina_box_workspace_stack_samples", descKey: "lumina_box_home_stack_desc",
      testId: "lumina-box-home-stack" },
  ];

  const cardClassName =
    "group grid min-w-0 grid-cols-[auto_1fr_auto] items-center gap-x-4 gap-y-1.5 rounded-2xl border border-[var(--surface-card-outline)] bg-[var(--surface-card)] p-5 text-left transition-colors hover:bg-[var(--nav-chip-hover)] focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[var(--focus-ring)] disabled:cursor-wait disabled:opacity-60 md:grid-cols-[1fr_auto] md:grid-rows-[auto_auto_1fr] md:items-start md:p-6";

  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="lumina-box-workspace">
      {view === "home" ? (
        <section ref={homeRegionRef} tabIndex={-1} aria-label={t("lumina_box_workspace_tabs")}
          className="flex min-h-0 flex-1 overflow-auto overscroll-y-contain px-3 outline-none sm:px-6 lg:px-10" data-testid="lumina-box-home">
          {/* margin:auto centers the card group in the area below the nav
              rails; on short/narrow windows the auto margins collapse to 0
              and the section scrolls from the top instead of clipping. */}
          <div className="m-auto w-full max-w-6xl py-5">
            {resume ? <button type="button" disabled={switching} data-testid="lumina-box-home-resume"
              className="mx-auto mb-4 flex w-full max-w-5xl items-center gap-4 rounded-2xl border border-[var(--surface-card-outline)] bg-[var(--surface-card)] px-5 py-4 text-left transition-colors hover:bg-[var(--nav-chip-hover)] focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[var(--focus-ring)] md:px-6"
              onClick={() => void chooseView(resume.task)}>
              <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-4 gap-y-1">
                <span className="font-semibold [overflow-wrap:anywhere]">{resume.name}</span>
                <span className="text-sm text-slate-600 tabular-nums dark:text-slate-300">
                  {t("lumina_box_home_sample_count").replace("{count}", String(resume.count)).replace("{total}", String(resume.total))}
                </span>
              </span>
              <span className="text-sm font-medium text-blue-700 dark:text-blue-300">
                {t(resume.task === "backing" ? "lumina_box_home_resume_backing" : "lumina_box_home_resume_material")}
              </span>
              <ArrowRightIcon aria-hidden="true" className="h-4 w-4 shrink-0 text-blue-700 dark:text-blue-300" />
            </button> : null}
            <div className="mx-auto grid max-w-5xl gap-4 md:grid-cols-3">
              {taskCards.map((card) => (
                <button key={card.view} type="button" disabled={switching || (resume?.task === card.view && !resume.startAnother)} data-testid={card.testId}
                  onClick={() => {
                    if (resume?.task === card.view) resume.startAnother?.();
                    void chooseView(card.view);
                  }} className={cardClassName}>
                  <span className="row-span-2 flex h-12 w-12 items-center justify-center rounded-[10px] bg-[var(--surface-well)] text-slate-700 md:row-span-1 md:mb-3 dark:text-slate-200">
                    <TaskIcon kind={card.view} />
                  </span>
                  <span className="self-end text-[15px] font-semibold md:col-span-2">{t(card.titleKey)}</span>
                  <span className="min-w-0 self-start text-sm leading-6 text-slate-600 md:col-span-2 dark:text-slate-300">{t(card.descKey)}</span>
                  <ArrowRightIcon aria-hidden="true" className="col-start-3 row-span-2 row-start-1 h-5 w-5 self-center text-slate-500 group-hover:text-current md:col-start-2 md:row-span-1 md:row-start-1 md:mb-3 dark:text-slate-400" />
                </button>
              ))}
            </div>
          </div>
        </section>
      ) : null}
      {view !== "home" ? (
        <div className="mx-auto flex w-full max-w-[76rem] shrink-0 flex-wrap items-center gap-x-3 px-2 pt-1 sm:px-4">
          <button type="button" ref={backButtonRef} disabled={switching} data-testid="lumina-box-back-home"
            onClick={() => void chooseView("home")}
            className="min-h-8 rounded-lg px-3 text-sm font-medium text-blue-700 shadow-none outline-none transition hover:text-blue-800 hover:underline focus:shadow-none focus:outline-none focus:ring-0 focus-visible:shadow-none focus-visible:outline-none focus-visible:ring-0 focus-visible:text-blue-800 focus-visible:underline active:text-blue-900 disabled:cursor-wait disabled:opacity-60 dark:text-blue-300 dark:hover:text-blue-200 dark:focus-visible:text-blue-200 dark:active:text-blue-100">
            <span aria-hidden="true">← </span>{t("lumina_box_back_to_home")}
          </button>
          {switching || switchFailed ? <p className="mt-1 text-xs text-slate-500 dark:text-slate-400" role="status" data-testid="lumina-box-workspace-switch-status">
            {t(switchFailed ? "lumina_box_workspace_switch_failed" : "lumina_box_workspace_disconnecting")}
          </p> : null}
        </div>
      ) : null}
      {visited.includes("material") || visited.includes("backing") ? (
        <div className={view === "material" || view === "backing" ? "min-h-0 flex-1" : "hidden"}
          inert={switching || (view !== "material" && view !== "backing")} aria-busy={switching}>
          <LuminaBoxMaterialPanel task={activeTask} taskEntry={taskEntry} onResumeChange={setResume} />
        </div>
      ) : null}
      {visited.includes("stack") ? (
        <div className={view === "stack" ? "min-h-0 flex-1" : "hidden"} inert={switching || view !== "stack"} aria-busy={switching}>
          <LuminaBoxStackSamplesPanel />
        </div>
      ) : null}
    </div>
  );
}
