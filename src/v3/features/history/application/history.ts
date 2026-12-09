import { uiIntlLocale } from "../../../shared/domain/locale";
import type { Dictation, Preferences } from "../../../shared/domain/contracts";
export function filterHistory(
  entries: Dictation[],
  query: string,
  period: number,
  now = Date.now(),
): Dictation[] {
  const needle = query.trim().toLocaleLowerCase("ru");
  return entries.filter(
    (e) =>
      (!period || now - Date.parse(e.createdAt) <= period * 86400000) &&
      (e.text + " " + (e.original ?? "") + " " + e.title)
        .toLocaleLowerCase("ru")
        .includes(needle),
  );
}
export function groupHistory(
  entries: Dictation[],
): { date: string; entries: Dictation[] }[] {
  const grouped = new Map<string, Dictation[]>();
  for (const entry of entries) {
    const date = new Date(entry.createdAt).toLocaleDateString(uiIntlLocale(), {
      day: "numeric",
      month: "long",
      year: "numeric",
    });
    grouped.set(date, [...(grouped.get(date) ?? []), entry]);
  }
  return [...grouped].map(([date, items]) => ({ date, entries: items }));
}
export function timeLabel(date: string) {
  return new Date(date).toLocaleTimeString("ru-RU", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

export function historyTrainerStatus(
  entry: Dictation,
  preferences: Preferences,
  now = Date.now(),
) {
  const analyticsRetentionDays =
    preferences.retentionDays === 0 ? Infinity : preferences.retentionDays;
  const retentionMs =
    Math.min(analyticsRetentionDays, preferences.historyRetentionDays) *
    86_400_000;
  const createdAt = Date.parse(entry.createdAt);
  if (
    !entry.original?.trim() ||
    entry.analysisStatus === "expired" ||
    !Number.isFinite(createdAt) ||
    now - createdAt >= retentionMs
  )
    return "unavailable";

  if (
    !preferences.historyEnabled ||
    !preferences.analyticsConsent ||
    !preferences.trainerEnabled
  )
    return "settingsRequired";

  if (entry.analyticsIncluded === false) return "excluded";
  if (entry.analysisStatus === "pending") return "pending";
  if (entry.analysisStatus === "failed") return "failed";
  if (entry.analysisStatus === "disabled" || entry.analysisReady === false)
    return "notAnalyzed";
  return "ready";
}
