import { useRef, useState } from "react";

/** Freeze each pending request before HTTP, then retire it only after its receipt is durable. */
export function useLuminaBoxCaptureJournal<T>(key: string, restore: () => T, compact: (value: T) => T) {
  const [journal, setJournal] = useState(restore);
  const [journalAvailable, setJournalAvailable] = useState(true);
  const journalRef = useRef(journal);
  const dirty = useRef(false);

  const persistJournal = (value: T, mode: "stage" | "commit" = "stage") => {
    // A normal save already persisted the exact request. Only failed staging needs another write.
    if (!dirty.current && value === journalRef.current) return true;
    const next = compact(value);
    try {
      localStorage.setItem(key, JSON.stringify(next));
      dirty.current = false;
    } catch {
      dirty.current = true;
      setJournalAvailable(false);
      // Keep a newly received reading in memory even if storage is full. When retiring
      // one, keep its *previous* pending request for an identical, deduplicated retry.
      if (mode === "commit") return false;
    }
    journalRef.current = next;
    setJournal(next);
    setJournalAvailable(!dirty.current);
    return !dirty.current;
  };
  return { journal, journalRef, persistJournal, journalAvailable };
}
