import { useLoaderData, useNavigate } from "react-router";
import { authenticate } from "../shopify.server";

// ─── Currency ───────────────────────────────────────────────────────────────
function symbolFor(code) {
  try {
    return new Intl.NumberFormat(undefined, { style: "currency", currency: code })
      .formatToParts(0).find((part) => part.type === "currency")?.value || code;
  } catch { return code || "£"; }
}

// ─── Type labels (shared with the rest of the app) ───────────────────────────
const TYPE_LABELS = {
  fixed_price: "Fixed price per item",
  buy_x_for_y: "Buy X for Y",
  percentage: "Percentage off",
  fixed_amount_off: "Fixed amount off",
  buy_x_get_y: "Buy X get Y free",
  bogo: "BOGO",
  tiered_percentage: "Volume / Tiered",
  spend_x_get_discount: "Spend X get % off",
  free_shipping: "Free shipping",
  tiered_buy_x_for_y: "Tiered Buy X for Y",
  gift_with_purchase: "Gift with Purchase",
  order_discount: "Order Discount",
};
const typeLabel = (t) => TYPE_LABELS[t] || t || "Discount";

// ─── Loader ───────────────────────────────────────────────────────────────
export const loader = async ({ request }) => {
  const { admin } = await authenticate.admin(request);

  const [productRes, discountRes, functionRes, shopRes] = await Promise.all([
    admin.graphql(`query { productsCount(query: "status:active") { count } }`),
    admin.graphql(`
      query {
        discountNodes(first: 100) {
          edges {
            node {
              id
              metafield(namespace: "fixed-price-discount", key: "config") { value }
              discount {
                ... on DiscountAutomaticApp {
                  title
                  status
                  startsAt
                  endsAt
                  appDiscountType { functionId }
                }
              }
            }
          }
        }
      }
    `),
    admin.graphql(`query { shopifyFunctions(first: 25) { nodes { id title apiType } } }`),
    admin.graphql(`query { shop { currencyCode } }`),
  ]);

  const productData = await productRes.json();
  const discountData = await discountRes.json();
  const functionData = await functionRes.json();
  const shopData = await shopRes.json();

  const totalProducts = productData.data?.productsCount?.count ?? 0;
  const currencyCode = shopData.data?.shop?.currencyCode ?? "GBP";

  // Only count discounts that belong to THIS app's function (ignore other apps' discounts)
  const discountFunction = functionData.data?.shopifyFunctions?.nodes?.find(
    (f) => f.title === "FlexDiscounts"
  );
  const fnId = discountFunction?.id ?? null;

  const nodes = (discountData.data?.discountNodes?.edges ?? [])
    .map((e) => {
      const d = e.node.discount;
      if (!d?.title) return null;
      // Skip discounts created by other apps
      if (fnId && d.appDiscountType?.functionId && d.appDiscountType.functionId !== fnId) return null;
      let type = null;
      try { type = e.node.metafield?.value ? JSON.parse(e.node.metafield.value).discountType : null; } catch {}
      return { title: d.title, status: d.status, startsAt: d.startsAt, endsAt: d.endsAt, type };
    })
    .filter(Boolean);

  const statusCounts = {
    active: nodes.filter((d) => d.status === "ACTIVE").length,
    scheduled: nodes.filter((d) => d.status === "SCHEDULED").length,
    expired: nodes.filter((d) => d.status === "EXPIRED").length,
  };

  const typeCounts = {};
  for (const d of nodes) {
    const key = d.type || "unknown";
    typeCounts[key] = (typeCounts[key] || 0) + 1;
  }
  const typeBreakdown = Object.entries(typeCounts)
    .map(([type, count]) => ({ type, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 5);

  const recentDiscounts = [...nodes]
    .sort((a, b) => new Date(b.startsAt || 0) - new Date(a.startsAt || 0))
    .slice(0, 5);

  return {
    totalProducts,
    totalDiscounts: nodes.length,
    statusCounts,
    typeBreakdown,
    recentDiscounts,
    currencyCode,
    functionStatus: discountFunction ? "active" : "not_deployed",
    functionId: discountFunction?.id ?? null,
  };
};

// ─── Design tokens ────────────────────────────────────────────────────────
const C = {
  navy: "#1a3a5c", navyLight: "#f0f4f8",
  green: "#008060", greenLight: "#e3f1ed", greenBorder: "#6ee7b7", greenText: "#065f46",
  blue: "#2563eb", blueLight: "#eff6ff", blueBorder: "#bfdbfe", blueText: "#1e40af",
  amber: "#d97706", amberLight: "#fffbeb",
  border: "#e1e3e5", bg: "#f6f6f7", surface: "#ffffff",
  text: "#1a1a1a", muted: "#6b7280", faint: "#9ca3af",
  successBg: "#d1fae5",
  warnBg: "#fef9c3", warnBorder: "#fde047", warnText: "#854d0e",
  errorBg: "#fee2e2", errorBorder: "#fca5a5", errorText: "#991b1b",
  scheduledBg: "#eff6ff", scheduledText: "#1e40af",
};

// ─── Icons (inline SVG) ──────────────────────────────────────────────────────
const Icon = {
  box: (c) => <svg width="20" height="20" viewBox="0 0 24 24" fill="none"><path d="M21 8l-9-5-9 5v8l9 5 9-5V8zM3 8l9 5 9-5M12 13v8" stroke={c} strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"/></svg>,
  tag: (c) => <svg width="20" height="20" viewBox="0 0 24 24" fill="none"><path d="M3 5a2 2 0 012-2h6l9 9-8 8-9-9V5z" stroke={c} strokeWidth="1.6" strokeLinejoin="round"/><circle cx="7.5" cy="7.5" r="1.3" fill={c}/></svg>,
  bolt: (c) => <svg width="20" height="20" viewBox="0 0 24 24" fill="none"><path d="M13 2L4 14h7l-1 8 9-12h-7l1-8z" stroke={c} strokeWidth="1.6" strokeLinejoin="round"/></svg>,
  check: (c) => <svg width="20" height="20" viewBox="0 0 24 24" fill="none"><path d="M20 6L9 17l-5-5" stroke={c} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/></svg>,
  gear: (c) => <svg width="18" height="18" viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="3" stroke={c} strokeWidth="1.6"/><path d="M19 12a7 7 0 00-.1-1l2-1.5-2-3.5-2.4 1a7 7 0 00-1.7-1L14.5 3h-5l-.3 2.5a7 7 0 00-1.7 1l-2.4-1-2 3.5L3 11a7 7 0 000 2l-2 1.5 2 3.5 2.4-1a7 7 0 001.7 1l.3 2.5h5l.3-2.5a7 7 0 001.7-1l2.4 1 2-3.5-2-1.5a7 7 0 00.1-1z" stroke={c} strokeWidth="1.3" strokeLinejoin="round"/></svg>,
  plus: (c) => <svg width="18" height="18" viewBox="0 0 24 24" fill="none"><path d="M12 5v14M5 12h14" stroke={c} strokeWidth="1.8" strokeLinecap="round"/></svg>,
  list: (c) => <svg width="18" height="18" viewBox="0 0 24 24" fill="none"><path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01" stroke={c} strokeWidth="1.6" strokeLinecap="round"/></svg>,
};

// ─── Primitives ───────────────────────────────────────────────────────────
function Card({ children, style = {} }) {
  return <div style={{ background: C.surface, border: `0.5px solid ${C.border}`, borderRadius: 12, ...style }}>{children}</div>;
}

function StatCard({ value, label, color, icon }) {
  return (
    <Card style={{ padding: "18px 20px", display: "flex", alignItems: "center", gap: 14 }}>
      <div style={{ width: 42, height: 42, borderRadius: 10, background: color + "16", display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>{icon}</div>
      <div>
        <div style={{ fontSize: 24, fontWeight: 700, color, lineHeight: 1.1 }}>{value}</div>
        <div style={{ fontSize: 12, color: C.muted, marginTop: 2 }}>{label}</div>
      </div>
    </Card>
  );
}

function ActionCard({ icon, title, description, cta, onClick, accent = false }) {
  return (
    <div onClick={onClick} role="button" tabIndex={0} onKeyDown={(e) => e.key === "Enter" && onClick()}
      style={{ background: C.surface, border: `${accent ? "1.5px" : "0.5px"} solid ${accent ? C.navy : C.border}`, borderRadius: 12, padding: "20px 22px", cursor: "pointer", transition: "border-color 0.15s, box-shadow 0.15s", display: "flex", flexDirection: "column" }}
      onMouseEnter={(e) => { e.currentTarget.style.borderColor = C.navy; e.currentTarget.style.boxShadow = "0 0 0 3px rgba(26,58,92,0.08)"; }}
      onMouseLeave={(e) => { e.currentTarget.style.borderColor = accent ? C.navy : C.border; e.currentTarget.style.boxShadow = "none"; }}>
      <div style={{ width: 38, height: 38, borderRadius: 8, background: C.navyLight, display: "flex", alignItems: "center", justifyContent: "center", marginBottom: 12 }}>{icon}</div>
      <div style={{ fontSize: 14, fontWeight: 600, color: C.text, marginBottom: 6 }}>{title}</div>
      <div style={{ fontSize: 13, color: C.muted, lineHeight: 1.6, flex: 1 }}>{description}</div>
      <div style={{ marginTop: 16, fontSize: 13, color: C.navy, fontWeight: 500, display: "flex", alignItems: "center", gap: 4 }}>
        {cta}
        <svg width="14" height="14" viewBox="0 0 14 14" fill="none"><path d="M5 3L9 7L5 11" stroke={C.navy} strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>
      </div>
    </div>
  );
}

function StatusBadge({ status }) {
  const map = {
    ACTIVE: { bg: C.successBg, color: C.greenText, border: C.greenBorder, label: "Active" },
    SCHEDULED: { bg: C.scheduledBg, color: C.scheduledText, border: C.blueBorder, label: "Scheduled" },
    EXPIRED: { bg: C.errorBg, color: C.errorText, border: C.errorBorder, label: "Expired" },
  };
  const s = map[status] || { bg: C.errorBg, color: C.errorText, border: C.errorBorder, label: "Inactive" };
  return <span style={{ display: "inline-block", background: s.bg, color: s.color, padding: "3px 10px", borderRadius: 20, fontSize: 11, fontWeight: 600, border: `0.5px solid ${s.border}` }}>{s.label}</span>;
}

// ─── Main component ───────────────────────────────────────────────────────
export default function Index() {
  const { totalProducts, totalDiscounts, statusCounts, typeBreakdown, recentDiscounts, functionStatus, functionId } = useLoaderData();
  const navigate = useNavigate();
  const isActive = functionStatus === "active";
  const hasDiscounts = totalDiscounts > 0;

  const statusSegments = [
    { key: "active", label: "Active", count: statusCounts.active, color: C.green },
    { key: "scheduled", label: "Scheduled", count: statusCounts.scheduled, color: C.blue },
    { key: "expired", label: "Expired", count: statusCounts.expired, color: "#dc2626" },
  ].filter((s) => s.count > 0);

  return (
    <>
      <style>{`* { box-sizing: border-box; }`}</style>
      <div style={{ maxWidth: 880, margin: "0 auto", padding: "32px 24px 48px", fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif" }}>

        {/* ── Header ── */}
        <div style={{ marginBottom: 24 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 6 }}>
            <div style={{ width: 38, height: 38, borderRadius: 9, background: C.navyLight, display: "flex", alignItems: "center", justifyContent: "center" }}>{Icon.tag(C.navy)}</div>
            <h1 style={{ fontSize: 21, fontWeight: 700, color: C.text, margin: 0 }}>FlexDiscounts</h1>
          </div>
          <p style={{ fontSize: 13, color: C.muted, margin: 0, paddingLeft: 50 }}>
            {hasDiscounts
              ? `Managing ${totalDiscounts} discount${totalDiscounts !== 1 ? "s" : ""} across ${totalProducts} product${totalProducts !== 1 ? "s" : ""} — applied automatically at checkout.`
              : "Create automatic discounts — fixed price, BOGO, tiered, order-level and more — applied at checkout."}
          </p>
        </div>

        {/* ── Function status banner ── */}
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "12px 16px", borderRadius: 10, background: isActive ? C.greenLight : C.warnBg, border: `0.5px solid ${isActive ? C.greenBorder : C.warnBorder}`, marginBottom: 24, gap: 12 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <div style={{ width: 8, height: 8, borderRadius: "50%", background: isActive ? C.green : "#ca8a04", flexShrink: 0 }} />
            <div>
              <div style={{ fontSize: 13, fontWeight: 500, color: isActive ? C.greenText : C.warnText }}>
                {isActive ? "Discount function is active and ready" : "Function not deployed — run shopify app deploy"}
              </div>
              {functionId && <div style={{ fontSize: 11, color: C.muted, marginTop: 2, fontFamily: "monospace" }}>ID: {functionId}</div>}
            </div>
          </div>
          {!isActive && <code style={{ background: "#fef08a", padding: "5px 10px", borderRadius: 6, fontSize: 12, color: C.warnText, whiteSpace: "nowrap", fontFamily: "monospace" }}>shopify app deploy</code>}
        </div>

        {/* ── Stats ── */}
        <div style={{ display: "grid", gridTemplateColumns: "repeat(4, 1fr)", gap: 12, marginBottom: 28 }}>
          <StatCard value={totalProducts} label="Total products" color={C.navy} icon={Icon.box(C.navy)} />
          <StatCard value={totalDiscounts} label="Total discounts" color={C.blue} icon={Icon.tag(C.blue)} />
          <StatCard value={statusCounts.active} label="Active now" color={C.green} icon={Icon.check(C.green)} />
          <StatCard value={isActive ? "ON" : "OFF"} label="Function status" color={isActive ? C.green : "#dc2626"} icon={Icon.bolt(isActive ? C.green : "#dc2626")} />
        </div>

        {/* ── Dynamic breakdowns (only when discounts exist) ── */}
        {hasDiscounts && (
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 14, marginBottom: 28 }}>
            <Card style={{ padding: "18px 20px" }}>
              <div style={{ fontSize: 13, fontWeight: 600, color: C.text, marginBottom: 14 }}>Discounts by status</div>
              <div style={{ display: "flex", height: 8, borderRadius: 6, overflow: "hidden", background: C.bg, marginBottom: 14 }}>
                {statusSegments.map((s) => (
                  <div key={s.key} title={`${s.label}: ${s.count}`} style={{ width: `${(s.count / totalDiscounts) * 100}%`, background: s.color }} />
                ))}
              </div>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 14 }}>
                {statusSegments.map((s) => (
                  <div key={s.key} style={{ display: "flex", alignItems: "center", gap: 6 }}>
                    <span style={{ width: 9, height: 9, borderRadius: 2, background: s.color }} />
                    <span style={{ fontSize: 12, color: C.muted }}>{s.label}</span>
                    <span style={{ fontSize: 12, fontWeight: 600, color: C.text }}>{s.count}</span>
                  </div>
                ))}
              </div>
            </Card>

            <Card style={{ padding: "18px 20px" }}>
              <div style={{ fontSize: 13, fontWeight: 600, color: C.text, marginBottom: 14 }}>Top discount types</div>
              <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                {typeBreakdown.map((t) => (
                  <div key={t.type} style={{ display: "flex", alignItems: "center", gap: 10 }}>
                    <span style={{ fontSize: 12, color: C.text, width: 150, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{typeLabel(t.type)}</span>
                    <div style={{ flex: 1, height: 6, background: C.bg, borderRadius: 4, overflow: "hidden" }}>
                      <div style={{ width: `${(t.count / totalDiscounts) * 100}%`, height: "100%", background: C.navy }} />
                    </div>
                    <span style={{ fontSize: 12, fontWeight: 600, color: C.muted, width: 18, textAlign: "right" }}>{t.count}</span>
                  </div>
                ))}
              </div>
            </Card>
          </div>
        )}

        {/* ── Quick actions ── */}
        <h2 style={{ fontSize: 14, fontWeight: 600, color: C.text, margin: "0 0 14px" }}>Quick actions</h2>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: 14, marginBottom: 28 }}>
          <ActionCard icon={Icon.gear(C.navy)} title="Setup tags & collections" description="Tag products and build a smart collection — needed before product-level discounts." cta="Go to setup" onClick={() => navigate("/app/setup")} />
          <ActionCard icon={Icon.plus(C.navy)} title="Create a discount" description="Fixed price, %, BOGO, tiered, gift, order-level and more — applied automatically at checkout." cta="Create discount" onClick={() => navigate("/app/discounts/new")} accent={!hasDiscounts} />
          <ActionCard icon={Icon.list(C.navy)} title="Manage discounts" description="Search, filter, activate, deactivate or bulk-edit your existing discounts." cta="View all discounts" onClick={() => navigate("/app/discounts")} />
        </div>

        {/* ── Recent discounts ── */}
        <Card>
          <div style={{ padding: "14px 20px", borderBottom: `0.5px solid ${C.border}`, display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <span style={{ fontSize: 14, fontWeight: 600, color: C.text }}>Recent discounts</span>
            <button onClick={() => navigate("/app/discounts/new")} style={{ fontSize: 12, fontWeight: 500, color: C.navy, background: C.navyLight, border: `0.5px solid ${C.border}`, borderRadius: 6, padding: "5px 12px", cursor: "pointer" }}>+ Create new</button>
          </div>

          {recentDiscounts.length > 0 ? (
            <>
              <div style={{ display: "grid", gridTemplateColumns: "2fr 1.3fr 110px 110px", padding: "9px 20px", background: C.bg, borderBottom: `0.5px solid ${C.border}`, fontSize: 11, fontWeight: 600, color: C.faint, textTransform: "uppercase", letterSpacing: "0.06em" }}>
                <span>Title</span><span>Type</span><span>Status</span><span>Created</span>
              </div>
              {recentDiscounts.map((d, i) => (
                <div key={i} onClick={() => navigate("/app/discounts")} style={{ display: "grid", gridTemplateColumns: "2fr 1.3fr 110px 110px", padding: "12px 20px", borderBottom: i < recentDiscounts.length - 1 ? "0.5px solid #f3f4f6" : "none", alignItems: "center", cursor: "pointer" }}
                  onMouseEnter={(e) => (e.currentTarget.style.background = C.bg)} onMouseLeave={(e) => (e.currentTarget.style.background = "transparent")}>
                  <span style={{ fontSize: 13, fontWeight: 500, color: C.text, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", paddingRight: 8 }}>{d.title}</span>
                  <span style={{ fontSize: 12, color: C.muted }}>{typeLabel(d.type)}</span>
                  <StatusBadge status={d.status} />
                  <span style={{ fontSize: 12, color: C.muted }}>{d.startsAt ? new Date(d.startsAt).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }) : "—"}</span>
                </div>
              ))}
            </>
          ) : (
            <div style={{ padding: "40px 24px", textAlign: "center" }}>
              <div style={{ width: 48, height: 48, borderRadius: 12, background: C.bg, display: "flex", alignItems: "center", justifyContent: "center", margin: "0 auto 14px" }}>{Icon.tag(C.navy)}</div>
              <div style={{ fontSize: 14, fontWeight: 500, color: C.text, marginBottom: 6 }}>No discounts yet</div>
              <div style={{ fontSize: 13, color: C.muted, marginBottom: 20 }}>Create your first discount to get started.</div>
              <button onClick={() => navigate("/app/discounts/new")} style={{ background: C.navy, color: "#fff", border: "none", padding: "10px 22px", borderRadius: 8, fontSize: 13, fontWeight: 500, cursor: "pointer" }}>Create first discount</button>
            </div>
          )}
        </Card>
      </div>
    </>
  );
}