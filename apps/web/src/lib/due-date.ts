import { useSyncExternalStore } from "react";

/** The card's due date on the wire is a timezone-free ISO `YYYY-MM-DD` day. */
export type DueState = "overdue" | "today" | "upcoming";

/** `YYYY-MM-DD` of a Date in the VIEWER'S local timezone (never toISOString — that is UTC). */
export function localISODate(date: Date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/** Lexicographic compare is chronological for ISO dates. */
export function dueState(dueDate: string, today: string = localISODate()): DueState {
  if (dueDate < today) return "overdue";
  if (dueDate === today) return "today";
  return "upcoming";
}

/** Parse `YYYY-MM-DD` as a LOCAL date. `new Date("2026-09-05")` is UTC midnight and
 * shifts a day in negative-offset timezones — always split instead. */
export function parseDueDate(dueDate: string): Date {
  const [y, m, d] = dueDate.split("-").map(Number);
  // `new Date(99, …)` means 1999, so the year is set on its own.
  const date = new Date(2000, 0, 1);
  date.setFullYear(y, m - 1, d);
  return date;
}

/** Badge text: "Sep 5", with the year only when it differs from the current one. */
export function formatDueDate(dueDate: string): string {
  const date = parseDueDate(dueDate);
  const opts: Intl.DateTimeFormatOptions = { month: "short", day: "numeric" };
  if (date.getFullYear() !== new Date().getFullYear()) opts.year = "numeric";
  return date.toLocaleDateString(undefined, opts);
}

export const DUE_STATE_META: Record<DueState, { className: string; prefix: string; label: string }> = {
  overdue: { className: "font-semibold text-destructive", prefix: "Overdue — was due", label: "Overdue" },
  today: { className: "font-semibold text-warning", prefix: "Due today —", label: "Today" },
  upcoming: { className: "", prefix: "Due", label: "" },
};

const todayListeners = new Set<() => void>();
let todayTimer: ReturnType<typeof setTimeout> | undefined;
const notifyToday = () => {
  for (const listener of todayListeners) listener();
};
function scheduleMidnight(): void {
  const now = new Date();
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  todayTimer = setTimeout(() => {
    notifyToday();
    scheduleMidnight();
  }, midnight.getTime() - now.getTime());
}
// A phone's timer does not count the time it slept, so midnight can pass unseen: coming back rechecks the day.
function onTodayVisible(): void {
  if (document.visibilityState !== "visible") return;
  clearTimeout(todayTimer);
  scheduleMidnight();
  notifyToday();
}
function subscribeToday(listener: () => void): () => void {
  todayListeners.add(listener);
  if (todayTimer === undefined) {
    scheduleMidnight();
    document.addEventListener("visibilitychange", onTodayVisible);
  }
  return () => {
    todayListeners.delete(listener);
    if (todayListeners.size === 0) {
      clearTimeout(todayTimer);
      todayTimer = undefined;
      document.removeEventListener("visibilitychange", onTodayVisible);
    }
  };
}

/** The viewer's local day, re-rendering at midnight and on returning to the page: memoized cards would otherwise keep yesterday's due state. One shared timer and listener. */
export function useToday(): string {
  return useSyncExternalStore(subscribeToday, localISODate);
}
