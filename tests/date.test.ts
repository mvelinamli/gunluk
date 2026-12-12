import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildMonthGrid,
  buildWeekGrid,
  formatDayCellLabel,
  formatTurkishDateLong,
  formatTurkishTime,
  getTodayKey,
  parseDateKey,
  shiftDateKey,
  toDateKey,
  type CalendarCell,
} from '../src/utils/date';

describe('date utils', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  describe('toDateKey', () => {
    it('formats a standard date as YYYY-MM-DD', () => {
      expect(toDateKey(new Date(2026, 10, 15))).toBe('2026-11-15');
    });

    it('zero-pads single-digit months and days', () => {
      expect(toDateKey(new Date(2026, 0, 5))).toBe('2026-01-05');
      expect(toDateKey(new Date(2026, 8, 9))).toBe('2026-09-09');
    });

    it('handles leap day and year-end dates', () => {
      expect(toDateKey(new Date(2024, 1, 29))).toBe('2024-02-29');
      expect(toDateKey(new Date(2025, 11, 31))).toBe('2025-12-31');
    });
  });

  describe('getTodayKey', () => {
    it('returns the current local date key', () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date(2026, 4, 15, 14, 30, 0));

      expect(getTodayKey()).toBe('2026-05-15');
    });

    it('handles single-digit dates and leap day near midnight boundaries', () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date(2026, 0, 1, 0, 0, 0));
      expect(getTodayKey()).toBe('2026-01-01');

      vi.setSystemTime(new Date(2024, 1, 29, 23, 59, 59));
      expect(getTodayKey()).toBe('2024-02-29');
    });
  });

  describe('parseDateKey', () => {
    it('parses a YYYY-MM-DD key into a local midnight Date', () => {
      const parsed = parseDateKey('2026-11-15');
      expect(parsed.getFullYear()).toBe(2026);
      expect(parsed.getMonth()).toBe(10);
      expect(parsed.getDate()).toBe(15);
      expect(parsed.getHours()).toBe(0);
      expect(parsed.getMinutes()).toBe(0);
      expect(parsed.getSeconds()).toBe(0);
    });

    it('parses single-digit month/day and leap day accurately', () => {
      const janFifth = parseDateKey('2026-01-05');
      expect(janFifth.getFullYear()).toBe(2026);
      expect(janFifth.getMonth()).toBe(0);
      expect(janFifth.getDate()).toBe(5);

      const leapDay = parseDateKey('2024-02-29');
      expect(leapDay.getFullYear()).toBe(2024);
      expect(leapDay.getMonth()).toBe(1);
      expect(leapDay.getDate()).toBe(29);
      expect(toDateKey(leapDay)).toBe('2024-02-29');
    });
  });

  describe('shiftDateKey', () => {
    it('shifts forward, backward, and by zero within the same month', () => {
      expect(shiftDateKey('2026-05-10', 3)).toBe('2026-05-13');
      expect(shiftDateKey('2026-05-10', -5)).toBe('2026-05-05');
      expect(shiftDateKey('2026-05-10', 0)).toBe('2026-05-10');
    });

    it('crosses month and year boundaries correctly', () => {
      expect(shiftDateKey('2026-01-31', 1)).toBe('2026-02-01');
      expect(shiftDateKey('2026-03-01', -1)).toBe('2026-02-28');
      expect(shiftDateKey('2025-12-31', 1)).toBe('2026-01-01');
      expect(shiftDateKey('2026-01-01', -1)).toBe('2025-12-31');
    });

    it('handles leap year February transitions', () => {
      expect(shiftDateKey('2024-02-28', 1)).toBe('2024-02-29');
      expect(shiftDateKey('2024-02-29', 1)).toBe('2024-03-01');
      expect(shiftDateKey('2024-03-01', -1)).toBe('2024-02-29');
    });
  });

  describe('formatTurkishDateLong', () => {
    it('formats a date key into a long Turkish date string with weekday', () => {
      expect(formatTurkishDateLong('2026-05-15')).toBe('15 Mayıs 2026 Cuma');
    });

    it('formats single-digit days and leap day correctly', () => {
      expect(formatTurkishDateLong('2026-01-01')).toBe('1 Ocak 2026 Perşembe');
      expect(formatTurkishDateLong('2024-02-29')).toBe('29 Şubat 2024 Perşembe');
    });
  });

  describe('formatTurkishTime', () => {
    it('formats an ISO timestamp in 24-hour Turkish HH:MM format', () => {
      const iso = new Date(2026, 4, 15, 14, 30, 0).toISOString();
      expect(formatTurkishTime(iso)).toBe('14:30');
    });

    it('zero-pads midnight and single-digit hours/minutes and handles end-of-day time', () => {
      const earlyMorning = new Date(2026, 0, 1, 0, 5, 0).toISOString();
      const singleDigitHour = new Date(2026, 0, 1, 7, 9, 0).toISOString();
      const endOfDay = new Date(2026, 11, 31, 23, 59, 0).toISOString();

      expect(formatTurkishTime(earlyMorning)).toBe('00:05');
      expect(formatTurkishTime(singleDigitHour)).toBe('07:09');
      expect(formatTurkishTime(endOfDay)).toBe('23:59');
    });
  });

  describe('formatDayCellLabel', () => {
    const makeCell = (overrides: Partial<CalendarCell>): CalendarCell => ({
      dateKey: '2026-05-15',
      dayNumber: 15,
      monthIndex: 4,
      inCurrentMonth: true,
      isToday: false,
      isWeekend: false,
      ...overrides,
    });

    it('returns the numeric day string for normal days in the current month', () => {
      expect(formatDayCellLabel(makeCell({ dayNumber: 15, inCurrentMonth: true }))).toBe('15');
    });

    it('returns only the day number for the 1st inside the current month and non-1st outside it', () => {
      expect(formatDayCellLabel(makeCell({ dayNumber: 1, monthIndex: 4, inCurrentMonth: true }))).toBe('1');
      expect(formatDayCellLabel(makeCell({ dayNumber: 30, monthIndex: 3, inCurrentMonth: false }))).toBe('30');
    });

    it('appends the short Turkish month name for the 1st day outside the current month', () => {
      expect(formatDayCellLabel(makeCell({ dayNumber: 1, monthIndex: 5, inCurrentMonth: false }))).toBe('1 Haz');
      expect(formatDayCellLabel(makeCell({ dayNumber: 1, monthIndex: 0, inCurrentMonth: false }))).toBe('1 Oca');
      expect(formatDayCellLabel(makeCell({ dayNumber: 1, monthIndex: 7, inCurrentMonth: false }))).toBe('1 Ağu');
    });
  });

  describe('buildMonthGrid', () => {
    it('builds a 42-cell Monday-first grid with accurate month, weekend, and today flags', () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date(2026, 4, 15, 10, 0, 0));

      const cells = buildMonthGrid(2026, 4); // May 2026 (starts on Friday)
      expect(cells).toHaveLength(42);
      expect(cells[0].dateKey).toBe('2026-04-27');
      expect(cells[0].inCurrentMonth).toBe(false);
      expect(cells[4].dateKey).toBe('2026-05-01');
      expect(cells[4].inCurrentMonth).toBe(true);
      expect(cells[34].dateKey).toBe('2026-05-31');
      expect(cells[34].inCurrentMonth).toBe(true);
      expect(cells[35].dateKey).toBe('2026-06-01');
      expect(cells[35].inCurrentMonth).toBe(false);
      expect(cells[41].dateKey).toBe('2026-06-07');

      const todayCells = cells.filter((c) => c.isToday);
      expect(todayCells).toHaveLength(1);
      expect(todayCells[0].dateKey).toBe('2026-05-15');

      cells.forEach((cell, idx) => {
        const expectedWeekend = idx % 7 === 5 || idx % 7 === 6;
        expect(cell.isWeekend).toBe(expectedWeekend);
      });
    });

    it('handles months starting on Monday and Sunday, leap February, and year boundaries', () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date(2026, 0, 1, 9, 0, 0));

      // June 2026 starts on Monday (startOffset = 0)
      const june2026 = buildMonthGrid(2026, 5);
      expect(june2026[0].dateKey).toBe('2026-06-01');
      expect(june2026[0].inCurrentMonth).toBe(true);

      // February 2026 starts on Sunday (startOffset = 6), non-leap year (28 days)
      const feb2026 = buildMonthGrid(2026, 1);
      expect(feb2026[0].dateKey).toBe('2026-01-26');
      expect(feb2026.filter((c) => c.inCurrentMonth)).toHaveLength(28);
      expect(feb2026.some((c) => c.dateKey === '2026-02-29')).toBe(false);

      // February 2024 is a leap year (29 days)
      const feb2024 = buildMonthGrid(2024, 1);
      expect(feb2024.filter((c) => c.inCurrentMonth)).toHaveLength(29);
      expect(feb2024.some((c) => c.dateKey === '2024-02-29' && c.inCurrentMonth)).toBe(true);

      // January 2026 includes leading days from December 2025
      const jan2026 = buildMonthGrid(2026, 0);
      expect(jan2026[0].dateKey).toBe('2025-12-29');
      expect(jan2026[0].inCurrentMonth).toBe(false);
      expect(jan2026[3].dateKey).toBe('2026-01-01');
      expect(jan2026[3].isToday).toBe(true);

      // December 2025 spills trailing days into January 2026
      const dec2025 = buildMonthGrid(2025, 11);
      expect(dec2025[0].dateKey).toBe('2025-12-01');
      expect(dec2025[31].dateKey).toBe('2026-01-01');
      expect(dec2025[31].inCurrentMonth).toBe(false);
    });
  });

  describe('buildWeekGrid', () => {
    it('builds a 7-day Monday-to-Sunday grid for a mid-week anchor', () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date(2026, 4, 13, 12, 0, 0));

      const cells = buildWeekGrid('2026-05-13'); // Wednesday
      expect(cells).toHaveLength(7);
      expect(cells.map((c) => c.dateKey)).toEqual([
        '2026-05-11',
        '2026-05-12',
        '2026-05-13',
        '2026-05-14',
        '2026-05-15',
        '2026-05-16',
        '2026-05-17',
      ]);
      expect(cells.every((c) => c.inCurrentMonth)).toBe(true);
      expect(cells.map((c) => c.isWeekend)).toEqual([false, false, false, false, false, true, true]);
      expect(cells.map((c) => c.isToday)).toEqual([false, false, true, false, false, false, false]);
    });

    it('returns the same week when anchored on Monday or Sunday', () => {
      const fromMonday = buildWeekGrid('2026-05-11');
      const fromSunday = buildWeekGrid('2026-05-17');

      expect(fromMonday.map((c) => c.dateKey)).toEqual(fromSunday.map((c) => c.dateKey));
      expect(fromMonday[0].dateKey).toBe('2026-05-11');
      expect(fromMonday[6].dateKey).toBe('2026-05-17');
    });

    it('handles month, year, and leap-day boundaries in a week', () => {
      // Year transition: 2026-01-01 (Thursday)
      const newYearWeek = buildWeekGrid('2026-01-01');
      expect(newYearWeek.map((c) => c.dateKey)).toEqual([
        '2025-12-29',
        '2025-12-30',
        '2025-12-31',
        '2026-01-01',
        '2026-01-02',
        '2026-01-03',
        '2026-01-04',
      ]);
      expect(newYearWeek.map((c) => c.inCurrentMonth)).toEqual([
        false,
        false,
        false,
        true,
        true,
        true,
        true,
      ]);

      // Leap day week: 2024-02-29 (Thursday)
      const leapWeek = buildWeekGrid('2024-02-29');
      expect(leapWeek.map((c) => c.dateKey)).toEqual([
        '2024-02-26',
        '2024-02-27',
        '2024-02-28',
        '2024-02-29',
        '2024-03-01',
        '2024-03-02',
        '2024-03-03',
      ]);
      expect(leapWeek.map((c) => c.inCurrentMonth)).toEqual([
        true,
        true,
        true,
        true,
        false,
        false,
        false,
      ]);
    });
  });
});
