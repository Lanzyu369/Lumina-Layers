import { useI18n } from "../i18n/context";
import { StatusBanner } from "./ui/panelPrimitives";

export default function LuminaBoxFirstTimeGuide() {
  const { t } = useI18n();

  return (
    <StatusBanner tone="info" data-testid="lumina-box-first-time-guide">
      <div>
        <h3 className="font-semibold">{t("lumina_box_workflow_guide_title")}</h3>
        <p className="mt-1 text-sm">{t("lumina_box_workflow_guide_message")}</p>
      </div>
    </StatusBanner>
  );
}
