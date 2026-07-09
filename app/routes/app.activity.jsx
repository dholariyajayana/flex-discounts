// app/routes/app.activity.jsx

import { useLoaderData } from "react-router";
import { authenticate } from "../shopify.server";
import db from "../db.server";

// ─── Loader ────────────────────────────────────────────────────────────────
export const loader = async ({ request }) => {
  const { session } = await authenticate.admin(request);
  const shop = session.shop;

  const logs = await db.discountLog.findMany({
    where: { shop },
    orderBy: { createdAt: "desc" },
    take: 200,
  });

  // Group by local date string (e.g. "02 May 2026")
  const groups = {};
  for (const log of logs) {
    const dateKey = new Date(log.createdAt).toLocaleDateString("en-GB", {
      day: "2-digit",
      month: "short",
      year: "numeric",
    });
    if (!groups[dateKey]) groups[dateKey] = [];
    groups[dateKey].push({
      id: log.id,
      discountId: log.discountId,
      discountName: log.discountName,
      action: log.action,
      time: new Date(log.createdAt).toLocaleTimeString("en-GB", {
        hour: "2-digit",
        minute: "2-digit",
        hour12: true,
      }),
    });
  }

  return { groups };
};

// ─── Design tokens ─────────────────────────────────────────────────────────
const C = {
  navy: "#1a3a5c",
  navyLight: "#f0f4f8",
  green: "#008060",
  greenLight: "#e3f1ed",
  greenBorder: "#6ee7b7",
  greenText: "#065f46",
  border: "#e1e3e5",
  bg: "#f6f6f7",
  surface: "#ffffff",
  text: "#1a1a1a",
  muted: "#6b7280",
  faint: "#9ca3af",
  errorText: "#991b1b",
  infoText: "#1e40af",
  warningText: "#92400e",
};

// ─── Action colour & verb ──────────────────────────────────────────────────
function actionMeta(action) {
  return {
    created:  { color: C.greenText,  verb: "created"     },
    updated:  { color: C.infoText,   verb: "updated"     },
    deleted:  { color: C.errorText,  verb: "deleted"     },
  }[action] ?? { color: C.muted, verb: action };
}

// ─── Dot indicator ─────────────────────────────────────────────────────────
function Dot({ action }) {
  const colors = {
    created: C.green,
    updated: C.navy,
    deleted: "#dc2626",
  };
  return (
    <div style={{
      width: 10, height: 10, borderRadius: "50%",
      background: colors[action] ?? C.faint,
      flexShrink: 0, marginTop: 2,
    }} />
  );
}

// ─── Page ──────────────────────────────────────────────────────────────────
export default function ActivityPage() {
  const { groups } = useLoaderData();
  const dateKeys = Object.keys(groups);
  const isEmpty = dateKeys.length === 0;

  return (
    <div style={{
      minHeight: "100vh", background: C.bg,
      fontFamily: "-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif",
      padding: "32px 40px", maxWidth: 900, margin: "0 auto",
    }}>

      {/* Back + title */}
      <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 24 }}>
        <a href="/app/discounts" style={{ color: C.muted, fontSize: 20, textDecoration: "none", lineHeight: 1 }}>←</a>
        <h1 style={{ fontSize: 22, fontWeight: 700, color: C.text, margin: 0 }}>Activity Logs</h1>
      </div>

      {/* Header card */}
      <div style={{
        background: C.surface, border: `0.5px solid ${C.border}`, borderRadius: 10,
        padding: "20px 24px", marginBottom: 24,
        display: "flex", alignItems: "center", justifyContent: "space-between",
      }}>
        <div>
          <div style={{ fontSize: 15, fontWeight: 600, color: C.text, marginBottom: 4 }}>
            Discount Activity History
          </div>
          <div style={{ fontSize: 13, color: C.muted, lineHeight: 1.5 }}>
            Track every action performed on discounts including creation, updates and deletion.
          </div>
        </div>
        {/* Icon */}
        <div style={{
          width: 52, height: 52, borderRadius: 10, background: C.navyLight,
          display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0,
        }}>
          <svg width="26" height="26" viewBox="0 0 24 24" fill="none">
            <path d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2m-6 9l2 2 4-4"
              stroke={C.navy} strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </div>
      </div>

      {/* Empty state */}
      {isEmpty ? (
        <div style={{
          background: C.surface, border: `0.5px solid ${C.border}`, borderRadius: 10,
          padding: "60px 40px", textAlign: "center",
        }}>
          <div style={{
            width: 56, height: 56, borderRadius: "50%", background: C.navyLight,
            display: "flex", alignItems: "center", justifyContent: "center",
            margin: "0 auto 16px",
          }}>
            <svg width="24" height="24" viewBox="0 0 24 24" fill="none">
              <path d="M12 8v4l3 3M12 3a9 9 0 100 18A9 9 0 0012 3z"
                stroke={C.navy} strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </div>
          <div style={{ fontSize: 15, fontWeight: 600, color: C.text, marginBottom: 6 }}>No activity yet</div>
          <div style={{ fontSize: 13, color: C.muted }}>
            Activity will appear here once discounts are created, updated, or deleted.
          </div>
        </div>
      ) : (
        <div style={{ background: C.surface, border: `0.5px solid ${C.border}`, borderRadius: 10, overflow: "hidden" }}>
          {dateKeys.map((dateKey, gi) => (
            <div key={dateKey}>
              {/* Date header */}
              <div style={{
                padding: "12px 24px",
                background: C.bg,
                borderBottom: `0.5px solid ${C.border}`,
                borderTop: gi > 0 ? `0.5px solid ${C.border}` : "none",
                fontSize: 13, fontWeight: 600, color: C.muted,
              }}>
                {dateKey}
              </div>

              {/* Log entries */}
              {groups[dateKey].map((log, li) => {
                const { color, verb } = actionMeta(log.action);
                const isLast = li === groups[dateKey].length - 1;
                return (
                  <div key={log.id} style={{
                    display: "flex", alignItems: "flex-start", gap: 14,
                    padding: "14px 24px",
                    borderBottom: !isLast ? `0.5px solid ${C.border}` : "none",
                  }}>
                    {/* Timeline dot */}
                    <div style={{ display: "flex", flexDirection: "column", alignItems: "center", paddingTop: 2 }}>
                      <Dot action={log.action} />
                      {!isLast && (
                        <div style={{ width: 1, flex: 1, background: C.border, marginTop: 4, minHeight: 20 }} />
                      )}
                    </div>

                    {/* Message */}
                    <div style={{ flex: 1, fontSize: 13, color: C.text, lineHeight: 1.6 }}>
                      Discount{" "}
                      <strong style={{ color: C.text }}>({log.discountId})</strong>
                      {" - "}
                      <strong style={{ color: C.text }}>{log.discountName}</strong>
                      {" has been "}
                      <strong style={{ color }}>
                        {verb}
                      </strong>
                      {" successfully"}
                      {log.action !== "deleted" ? "." : "."}
                    </div>

                    {/* Time */}
                    <div style={{ fontSize: 12, color: C.faint, flexShrink: 0, paddingTop: 2 }}>
                      {log.time}
                    </div>
                  </div>
                );
              })}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}