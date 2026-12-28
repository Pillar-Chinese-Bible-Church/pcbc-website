export const gatheringWeekdays = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
export const gatheringTimePattern = /^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/;

// The Portal cannot edit weekly gatherings yet. Retire this correction when
// the homepage settings are updated. Never change the stored release snapshot.
export function currentHomepage(homepage) {
  const index = homepage.week.gatherings.findIndex(g =>
    g.name.en === "Women’s Fellowship" && g.name.zh === "姐妹会" &&
    g.weekday === "mon" && g.time === "10:45");
  if (index === -1) return homepage;

  const view = structuredClone(homepage);
  view.week.gatherings[index].weekday = "tue";
  for (const { text } of view.life.rows) {
    text.zh = text.zh.replace(/^每周一上午姐妹会/, "每周二上午姐妹会");
    text.en = text.en.replace(/^Every Monday morning there’s Women’s Fellowship/, "Every Tuesday morning there’s Women’s Fellowship");
  }
  return view;
}

export function weeklySchedule(gatherings, locale) {
  const days = new Map(gatheringWeekdays.map(weekday => [weekday, new Map()]));
  for (const gathering of gatherings) {
    const times = days.get(gathering.weekday);
    if (!times.has(gathering.time)) times.set(gathering.time, []);
    times.get(gathering.time).push(gathering);
  }

  // Use a fixed week starting on Monday to localize recurring wall-clock times.
  const firstMonday = Date.UTC(2024, 0, 1);
  const dayLength = 24 * 60 * 60 * 1000;
  const weekdayFormat = new Intl.DateTimeFormat(locale, { timeZone: "UTC", weekday: "long" });
  const timeFormat = new Intl.DateTimeFormat(locale, {
    timeZone: "UTC", hour: "numeric", minute: "2-digit", hour12: true,
  });
  const schedule = [];
  for (const [index, weekday] of gatheringWeekdays.entries()) {
    const times = days.get(weekday);
    if (!times.size) continue;
    const slots = [...times.keys()].sort().map(time => ({
      time,
      label: timeFormat.format(new Date(`2024-01-01T${time}:00Z`)),
      gatherings: times.get(time),
    }));
    schedule.push({ label: weekdayFormat.format(firstMonday + index * dayLength), slots });
  }
  return schedule;
}
