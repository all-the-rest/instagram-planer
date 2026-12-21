/**
 * Pure slot math for the profile grid (issue #102, phase B). No DOM and no
 * network: the functions are concatenated into the client script and evaluated
 * on their own in the tests, so the distribution is one tested source.
 *
 * Slots are wall-clock times ("Mo-Fr 11:30", "Sa-So 10:30") in the draft's
 * local timezone; the server converts scheduleLocal to UTC per draft.
 */
export const SLOTS = `
  const WEEKDAYS = ["So", "Mo", "Di", "Mi", "Do", "Fr", "Sa"];
  function pad2(value) { return String(value).padStart(2, "0"); }
  function localStamp(date) {
    return date.getFullYear() + "-" + pad2(date.getMonth() + 1) + "-" + pad2(date.getDate()) +
      "T" + pad2(date.getHours()) + ":" + pad2(date.getMinutes());
  }
  function parseLocalStamp(value) {
    const match = /^(\\d{4})-(\\d{2})-(\\d{2})T(\\d{2}):(\\d{2})$/.exec(String(value || ""));
    if (!match) return null;
    const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]), Number(match[4]), Number(match[5]));
    return Number.isNaN(date.getTime()) ? null : date;
  }
  function defaultSlots() {
    return [
      { days: [1, 2, 3, 4, 5], time: "11:30" },
      { days: [1, 2, 3, 4, 5], time: "18:30" },
      { days: [0, 6], time: "10:30" },
    ];
  }
  function normalizeSlots(slots) {
    const out = [];
    for (const slot of Array.isArray(slots) ? slots : []) {
      const days = Array.isArray(slot && slot.days)
        ? [...new Set(slot.days.map(Number).filter((day) => day >= 0 && day <= 6))].sort() : [];
      const time = slot && /^([01]\\d|2[0-3]):[0-5]\\d$/.test(String(slot.time)) ? String(slot.time) : "";
      if (days.length && time) out.push({ days, time });
    }
    return out.length ? out : defaultSlots();
  }
  function slotMinutes(slot) {
    const parts = String(slot.time).split(":");
    return Number(parts[0]) * 60 + Number(parts[1]);
  }
  function slotTimesForDay(slots, day) {
    return normalizeSlots(slots)
      .filter((slot) => slot.days.includes(day))
      .map(slotMinutes)
      .sort((a, b) => a - b);
  }
  /** Next slots strictly after startLocal, in order, skipping empty days. */
  function allocateSlots(startLocal, slots, count) {
    const start = parseLocalStamp(startLocal) || new Date();
    const result = [];
    for (let offset = 0; offset < 370 && result.length < count; offset++) {
      const day = new Date(start.getFullYear(), start.getMonth(), start.getDate() + offset);
      for (const minutes of slotTimesForDay(slots, day.getDay())) {
        const at = new Date(day.getFullYear(), day.getMonth(), day.getDate(), Math.floor(minutes / 60), minutes % 60);
        if (at.getTime() <= start.getTime()) continue;
        result.push(localStamp(at));
        if (result.length >= count) break;
      }
    }
    return result;
  }
  function slotLabel(slot) {
    const days = slot.days;
    const all = days.length === 7;
    const weekdays = days.length === 5 && [1, 2, 3, 4, 5].every((day) => days.includes(day));
    const weekend = days.length === 2 && days.includes(0) && days.includes(6);
    return (all ? "täglich" : weekdays ? "Mo–Fr" : weekend ? "Sa–So" : days.map((day) => WEEKDAYS[day]).join(" "))
      + " " + slot.time;
  }
  function slotsLabel(slots) { return normalizeSlots(slots).map(slotLabel).join(" · "); }
  /** Best hours become weekday slots; empty insights fall back to neutral slots. */
  function slotsFromHours(hours) {
    const list = [...new Set((Array.isArray(hours) ? hours : []).map(Number)
      .filter((hour) => Number.isInteger(hour) && hour >= 0 && hour <= 23))].sort((a, b) => a - b);
    if (!list.length) return defaultSlots();
    return list.map((hour) => ({ days: [1, 2, 3, 4, 5], time: pad2(hour) + ":00" }));
  }
`;
