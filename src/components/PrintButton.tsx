"use client";

/** Opens the browser's print dialog (the page's print CSS leaves only the sign on paper). */
export function PrintButton({ label = "Print" }: { label?: string }) {
  return (
    <button type="button" className="btn primary" onClick={() => window.print()}>
      {label}
    </button>
  );
}
