import { useState, useEffect } from "react";

interface ClockData {
  date: string;
  time: string;
  timeShort: string;
  combined: string;
}

export function useClock(locale: string = "th-TH"): ClockData {
  const [now, setNow] = useState<Date | null>(null);

  useEffect(() => {
    setNow(new Date());
    const interval = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(interval);
  }, []);

  if (!now) return { date: "", time: "", timeShort: "", combined: "" };

  const date = now.toLocaleDateString(locale, {
    weekday: "short",
    day: "numeric",
    month: "short",
    year: "numeric",
  });

  const time = now.toLocaleTimeString(locale, {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });

  const timeShort = now.toLocaleTimeString(locale, {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });

  return { date, time, timeShort, combined: `${date} · ${time}` };
}
