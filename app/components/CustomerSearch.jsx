// app/components/CustomerSearch.jsx
// Drop-in replacement for the email TagInput in the Customer eligibility step.
//
// Usage:
//   <CustomerSearch
//     selectedEmails={specificCustomerEmails}
//     onAdd={(email) => setSpecificCustomerEmails((p) => [...p, email])}
//     onRemove={(email) => setSpecificCustomerEmails((p) => p.filter((e) => e !== email))}
//   />
//
// Behaviour:
//   • Types 2+ chars -> debounced search of store customers (/app/api/customers)
//   • Click a result -> adds that customer's email as a chip
//   • If no scope / no matches -> lets you press Enter to add the typed email manually
//   • Self-contained styling so it works in any of your wizard files.

import { useEffect, useRef, useState } from "react";
import { useFetcher } from "react-router";

const COL = {
  navy: "#1a3a5c", navyLight: "#f0f4f8", border: "#e1e3e5",
  surface: "#ffffff", text: "#1a1a1a", muted: "#6b7280", infoBorder: "#bfdbfe",
};

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function CustomerSearch({ selectedEmails = [], onAdd, onRemove }) {
  const fetcher = useFetcher();
  const [term, setTerm] = useState("");
  const [open, setOpen] = useState(false);
  const debounceRef = useRef(null);
  const boxRef = useRef(null);

  // Debounced search
  useEffect(() => {
    clearTimeout(debounceRef.current);
    const q = term.trim();
    if (q.length < 2) { setOpen(false); return; }
    debounceRef.current = setTimeout(() => {
      fetcher.load(`/app/api/customers?query=${encodeURIComponent(q)}`);
      setOpen(true);
    }, 300);
    return () => clearTimeout(debounceRef.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [term]);

  // Close dropdown on outside click
  useEffect(() => {
    const handler = (e) => { if (boxRef.current && !boxRef.current.contains(e.target)) setOpen(false); };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, []);

  const results = (fetcher.data?.customers || []).filter(
    (c) => !selectedEmails.includes(c.email)
  );
  const scopeMissing = fetcher.data?.scopeMissing;
  const apiError = fetcher.data?.error;
  const loading = fetcher.state !== "idle";

  const addEmail = (email) => {
    const val = (email || "").trim().toLowerCase();
    if (val && !selectedEmails.includes(val)) onAdd(val);
    setTerm("");
    setOpen(false);
  };

  const onKeyDown = (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      // Enter adds the typed value if it's a valid email (manual fallback)
      if (EMAIL_RE.test(term.trim())) addEmail(term);
    }
  };

  return (
    <div ref={boxRef} style={{ position: "relative" }}>
      <input
        value={term}
        onChange={(e) => setTerm(e.target.value)}
        onKeyDown={onKeyDown}
        onFocus={() => { if (results.length) setOpen(true); }}
        placeholder="Search by name or email…"
        style={{
          width: "100%", padding: "9px 12px", border: `0.5px solid ${COL.border}`,
          borderRadius: 6, fontSize: 14, color: COL.text, background: COL.surface,
          boxSizing: "border-box", outline: "none",
        }}
      />

      {open && (
        <div style={{
          position: "absolute", top: "calc(100% + 4px)", left: 0, right: 0, zIndex: 20,
          background: COL.surface, border: `0.5px solid ${COL.border}`, borderRadius: 8,
          boxShadow: "0 4px 16px rgba(0,0,0,0.12)", maxHeight: 240, overflowY: "auto",
        }}>
          {loading && (
            <div style={{ padding: "10px 14px", fontSize: 13, color: COL.muted }}>Searching…</div>
          )}

          {!loading && results.map((c) => (
            <button
              key={c.id}
              onClick={() => addEmail(c.email)}
              style={{
                display: "block", width: "100%", textAlign: "left", padding: "9px 14px",
                background: "none", border: "none", cursor: "pointer", fontSize: 13, color: COL.text,
              }}
              onMouseEnter={(e) => (e.currentTarget.style.background = COL.navyLight)}
              onMouseLeave={(e) => (e.currentTarget.style.background = "none")}
            >
              <span style={{ fontWeight: 600 }}>{c.name || c.email}</span>
              {c.name && <span style={{ color: COL.muted }}> · {c.email}</span>}
            </button>
          ))}

          {!loading && results.length === 0 && (
            <div style={{ padding: "10px 14px", fontSize: 13, color: COL.muted, lineHeight: 1.5 }}>
              {scopeMissing
                ? "Customer search isn't authorized yet — run `shopify app deploy` and reopen the app to grant read_customers. "
                : apiError
                ? `Search unavailable (${apiError}). `
                : "No matching customers. "}
              {EMAIL_RE.test(term.trim())
                ? <>Press <strong>Enter</strong> to add “{term.trim()}”.</>
                : "Type a full email address to add it manually."}
            </div>
          )}
        </div>
      )}

      {selectedEmails.length > 0 && (
        <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 8 }}>
          {selectedEmails.map((email) => (
            <span key={email} style={{
              display: "inline-flex", alignItems: "center", gap: 4, padding: "3px 10px",
              background: COL.navyLight, border: `0.5px solid ${COL.infoBorder}`, borderRadius: 20,
              fontSize: 12, color: COL.navy, fontWeight: 500,
            }}>
              {email}
              <button
                onClick={() => onRemove(email)}
                style={{ background: "none", border: "none", cursor: "pointer", color: COL.muted, fontSize: 14, lineHeight: 1, padding: 0, marginLeft: 2 }}
              >×</button>
            </span>
          ))}
        </div>
      )}
    </div>
  );
}