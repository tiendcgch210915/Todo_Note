import { addDays, dayDiff } from "./time.js";

export type HabitStreak = { current: number; longest: number };

export const calculateHabitStreak = (
  logs: ReadonlyMap<string, boolean>,
  today: string,
  start: string,
  end: string | null,
  interval: number,
): HabitStreak => {
  const lastDay = end !== null && end < today ? end : today;
  const elapsed = dayDiff(start, lastDay);
  let anchor = elapsed >= 0 ? addDays(lastDay, -(elapsed % interval)) : lastDay;
  if (anchor === today && !logs.has(today)) anchor = addDays(anchor, -interval);

  let current = 0;
  let longest = 0;
  let run = 0;
  let usedFreeze = false;
  let previous: string | undefined;

  for (const date of [...logs.keys()].sort()) {
    if (!logs.get(date) || date < start || (end !== null && date > end)) continue;
    if (dayDiff(start, date) % interval !== 0) continue;

    const distance = previous === undefined ? 0 : dayDiff(previous, date);
    if (distance === 2 * interval && !usedFreeze) {
      usedFreeze = true;
    } else if (distance !== interval) {
      run = 0;
      usedFreeze = false;
    }

    run++;
    longest = Math.max(longest, run);
    previous = date;
    if (date <= anchor) {
      const remaining = dayDiff(date, anchor);
      current = remaining === 0 || (remaining === interval && !usedFreeze) ? run : 0;
    }
  }

  return { current, longest };
};
