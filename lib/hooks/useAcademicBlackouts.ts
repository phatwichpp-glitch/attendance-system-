"use client";
import { useState, useEffect, useCallback } from "react";
import { AcademicBlackout } from "@/types";

// Shared CRUD for the admin-wide "no auto-open" date ranges (academic_calendar
// sheet) — used by both the visual Calendar page and the quick-add card on a
// course's Semester Settings page, so add/delete stay consistent wherever the
// admin enters them from.
export function useAcademicBlackouts() {
  const [blackouts, setBlackouts] = useState<AcademicBlackout[] | null>(null);
  const [loadError, setLoadError] = useState("");
  const [saving, setSaving] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const fetchBlackouts = () => {
      fetch("/api/sheets/academic-calendar", { cache: "no-store" })
        .then((res) => (res.ok ? res.json() : Promise.reject(new Error("load_failed"))))
        .then((d) => {
          if (cancelled) return;
          setBlackouts(d.blackouts ?? []);
          setLoadError("");
        })
        .catch(() => {
          if (!cancelled) setLoadError("โหลดข้อมูลไม่สำเร็จ");
        });
    };
    fetchBlackouts();
    const onPageShow = (e: PageTransitionEvent) => {
      if (e.persisted) fetchBlackouts();
    };
    window.addEventListener("pageshow", onPageShow);
    return () => {
      cancelled = true;
      window.removeEventListener("pageshow", onPageShow);
    };
  }, []);

  const addBlackout = useCallback(
    async (input: { start_date: string; end_date: string; label: string }): Promise<{ ok: true } | { ok: false; error: string }> => {
      setSaving(true);
      try {
        const res = await fetch("/api/sheets/academic-calendar", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(input),
        });
        const d = await res.json();
        if (!res.ok) {
          return { ok: false, error: d.error === "end_before_start" ? "วันสิ้นสุดต้องไม่ก่อนวันเริ่มต้น" : "บันทึกไม่สำเร็จ" };
        }
        setBlackouts((prev) => [...(prev ?? []), d.blackout].sort((a, b) => a.start_date.localeCompare(b.start_date)));
        return { ok: true };
      } catch {
        return { ok: false, error: "บันทึกไม่สำเร็จ" };
      } finally {
        setSaving(false);
      }
    },
    []
  );

  const removeBlackout = useCallback(async (b: AcademicBlackout): Promise<boolean> => {
    setDeletingId(b.id);
    try {
      const res = await fetch(`/api/sheets/academic-calendar?id=${encodeURIComponent(b.id)}`, { method: "DELETE" });
      if (!res.ok) return false;
      setBlackouts((prev) => (prev ?? []).filter((x) => x.id !== b.id));
      return true;
    } finally {
      setDeletingId(null);
    }
  }, []);

  return { blackouts, loadError, saving, deletingId, addBlackout, removeBlackout };
}
