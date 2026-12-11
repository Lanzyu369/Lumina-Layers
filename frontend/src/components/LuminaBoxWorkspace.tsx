import { useEffect, useRef, useState } from "react";
import { useI18n } from "../i18n/context";
import { useLuminaBoxBackedGradientSerialStore } from "../stores/luminaBoxBackedGradientSerialStore";
import { useLuminaBoxMaterialNavigation } from "../stores/luminaBoxMaterialNavigation";
import { useLuminaBoxStackSerialStore } from "../stores/luminaBoxStackSerialStore";
import LuminaBoxMaterialPanel from "./LuminaBoxMaterialPanel";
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
    "flex min-h-48 flex-1 flex-col rounded-2xl border border-[var(--surface-card-outline)] bg-[var(--surface-panel-strong)] p-6 text-left shadow-sm outline-none transition hover:shadow-md focus:ring-4 focus:ring-[var(--focus-ring)] disabled:cursor-wait disabled:opacity-60";

  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="lumina-box-workspace">
      {view === "home" ? (
        <section ref={homeRegionRef} tabIndex={-1} aria-label={t("lumina_box_workspace_tabs")}
          className="flex min-h-0 flex-1 overflow-auto px-3 outline-none sm:px-6 lg:px-10" data-testid="lumina-box-home">
          {/* margin:auto centers the card group in the area below the nav
              rails; on short/narrow windows the auto margins collapse to 0
              and the section scrolls from the top instead of clipping. */}
          <div className="m-auto w-full max-w-6xl py-5">
            <div className="flex flex-col gap-5 md:flex-row">
              {taskCards.map((card) => (
                <button key={card.view} type="button" disabled={switching} data-testid={card.testId}
                  onClick={() => void chooseView(card.view)} className={cardClassName}>
                  <span className="flex h-14 w-14 items-center justify-center rounded-2xl bg-slate-100 text-slate-600 dark:bg-slate-700/60 dark:text-slate-300">
                    <TaskIcon kind={card.view} />
                  </span>
                  <span className="mt-4 text-lg font-bold">{t(card.titleKey)}</span>
                  <span className="mt-2 flex-1 text-sm leading-6 text-slate-500 dark:text-slate-400">{t(card.descKey)}</span>
                  <span aria-hidden="true" className="mt-4 self-end text-lg leading-none text-slate-400 dark:text-slate-500">→</span>
                </button>
              ))}
            </div>
          </div>
        </section>
      ) : null}
      {view !== "home" ? (
        <div className="shrink-0 px-3 pt-3 sm:px-5 lg:px-7">
          <button type="button" ref={backButtonRef} disabled={switching} data-testid="lumina-box-back-home"
            onClick={() => void chooseView("home")}
            className="min-h-10 rounded-lg px-3 text-sm font-semibold text-blue-700 shadow-none outline-none transition hover:text-blue-800 hover:underline focus:shadow-none focus:outline-none focus:ring-0 focus-visible:shadow-none focus-visible:outline-none focus-visible:ring-0 focus-visible:text-blue-800 focus-visible:underline active:text-blue-900 disabled:cursor-wait disabled:opacity-60 dark:text-blue-300 dark:hover:text-blue-200 dark:focus-visible:text-blue-200 dark:active:text-blue-100">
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
          <LuminaBoxMaterialPanel task={activeTask} taskEntry={taskEntry} />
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
