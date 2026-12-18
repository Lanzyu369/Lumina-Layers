/**
 * Shared helpers for rendering quick-recolor recipe suggestions.
 * 快速换色中配方推荐的共享展示辅助函数。
 */

/** One printable channel shown inside recipe layer chips. */
export interface RecipeChannel {
  name: string;
  hex: string | null;
}

/** CAM16-UCS thresholds that map to user-facing match-quality labels. */
const CAM16_UCS_CLOSE = 2;
const CAM16_UCS_NEAR = 5;

/** Return the i18n key describing how close a CAM16-UCS match is. */
export function cam16UcsQualityKey(distance: number): string {
  if (distance <= CAM16_UCS_CLOSE) return "quick_replace_cam16_ucs_close";
  if (distance <= CAM16_UCS_NEAR) return "quick_replace_cam16_ucs_near";
  return "quick_replace_cam16_ucs_far";
}

/** Human-readable layer list, viewing face first (e.g. ``Red / White``). */
export function describeRecipeLayers(
  recipe: number[],
  channels: RecipeChannel[],
): string {
  return recipe
    .map((index) => channels[index]?.name ?? `#${index}`)
    .join(" / ");
}
