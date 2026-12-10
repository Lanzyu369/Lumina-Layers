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
    <svg width="32" height="32" viewBox="0 0 32 32" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
      <circle cx="15" cy="15" r="10.5" />
      <circle cx="15" cy="15" r="5" />
      <path d="M15 4.5v3M15 22.5v3M4.5 15h3M22.5 15h3" />
      <path d="M24 8.5l4-3M27.6 12.6l3 .8-1.2 2.7" />
    </svg>
  );
  if (kind === "backing") return (
    <svg width="34" height="34" viewBox="0 0 34 34" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
      <rect x="4" y="7" width="26" height="20" rx="3" />
      <path d="M17 7v20" strokeLinecap="round" />
      <path d="M4 12h26M4 22h26" strokeLinecap="round" opacity=".55" />
    </svg>
  );
  return (
    <svg width="34" height="34" viewBox="0 0 34 34" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" aria-hidden="true">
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
  const homeTitleRef = useRef<HTMLHeadingElement | null>(null);
  const pendingFocusRef = useRef<WorkspaceView | null>(null);
  useEffect(() => () => { switchRef.current?.abort(); }, []);

  useEffect(() => {
    if (pendingFocusRef.current !== view) return;
    pendingFocusRef.current = null;
    if (view === "home") homeTitleRef.current?.focus();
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
    ctaKey: string;
    testId: string;
    primary?: boolean;
    chipKey?: string;
  }> = [
    { view: "material", titleKey: "lumina_box_home_new_material_title", descKey: "lumina_box_home_new_material_desc",
      ctaKey: "lumina_box_home_new_material_cta", testId: "lumina-box-home-material", primary: true, chipKey: "lumina_box_home_new_material_chip" },
    { view: "backing", titleKey: "lumina_box_home_backing_title", descKey: "lumina_box_home_backing_desc",
      ctaKey: "lumina_box_home_backing_cta", testId: "lumina-box-home-backing" },
    { view: "stack", titleKey: "lumina_box_workspace_stack_samples", descKey: "lumina_box_home_stack_desc",
      ctaKey: "lumina_box_home_stack_cta", testId: "lumina-box-home-stack" },
  ];

  const cardClassName = (primary?: boolean) =>
    `flex min-h-56 flex-1 flex-col rounded-2xl border bg-[var(--surface-panel-strong)] p-6 text-left shadow-sm outline-none transition hover:shadow-md focus:ring-4 focus:ring-[var(--focus-ring)] disabled:cursor-wait disabled:opacity-60 ${
      primary ? "border-2 border-blue-600 dark:border-blue-400" : "border-[var(--surface-card-outline)]"}`;

  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="lumina-box-workspace">
      {view === "home" ? (
        <div className="min-h-0 flex-1 overflow-auto px-3 py-5 sm:px-6 lg:px-10" data-testid="lumina-box-home">
          <div className="mx-auto max-w-6xl">
            <h2 ref={homeTitleRef} tabIndex={-1} className="text-2xl font-bold outline-none">{t("lumina_box_home_title")}</h2>
            <p className="mt-1.5 text-sm text-slate-500 dark:text-slate-400">{t("lumina_box_home_subtitle")}</p>
            <div className="mt-6 flex flex-col gap-5 md:flex-row">
              {taskCards.map((card) => (
                <button key={card.view} type="button" disabled={switching} data-testid={card.testId}
                  onClick={() => void chooseView(card.view)} className={cardClassName(card.primary)}>
                  <span className={`flex h-14 w-14 items-center justify-center rounded-2xl ${
                    card.primary ? "bg-blue-50 text-blue-600 dark:bg-blue-500/15 dark:text-blue-300" : "bg-slate-100 text-slate-600 dark:bg-slate-700/60 dark:text-slate-300"}`}>
                    <TaskIcon kind={card.view} />
                  </span>
                  <span className="mt-4 text-lg font-bold">{t(card.titleKey)}</span>
                  <span className="mt-2 flex-1 text-sm leading-6 text-slate-500 dark:text-slate-400">{t(card.descKey)}</span>
                  {card.chipKey ? <span className="mt-3 inline-block self-start rounded-full bg-blue-50 px-2.5 py-0.5 text-xs font-semibold text-blue-700 dark:bg-blue-500/15 dark:text-blue-300">{t(card.chipKey)}</span> : null}
                  <span className={`mt-4 inline-block self-start rounded-lg px-5 py-2.5 text-sm font-semibold ${
                    card.primary ? "bg-blue-600 text-white" : "border border-slate-300 text-slate-700 dark:border-slate-600 dark:text-slate-100"}`}>{t(card.ctaKey)}</span>
                </button>
              ))}
            </div>
          </div>
        </div>
      ) : null}
      {view !== "home" ? (
        <div className="shrink-0 px-3 pt-3 sm:px-5 lg:px-7">
          <button type="button" ref={backButtonRef} disabled={switching} data-testid="lumina-box-back-home"
            onClick={() => void chooseView("home")}
            className="min-h-10 rounded-lg px-3 text-sm font-semibold text-blue-700 outline-none transition hover:underline focus:ring-4 focus:ring-[var(--focus-ring)] disabled:cursor-wait disabled:opacity-60 dark:text-blue-300">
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
