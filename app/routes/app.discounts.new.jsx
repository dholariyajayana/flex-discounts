import { useState, useEffect } from "react";
import {
  useLoaderData, useSubmit, useNavigation,
  useActionData, useSearchParams, useNavigate,
} from "react-router";
import { authenticate } from "../shopify.server";
import { CustomerSearch } from "../components/CustomerSearch";

// ─── Currency ──────────────────────────────────────────────────────────────
let SYM = "£";
function symbolFor(code) {
  try {
    return new Intl.NumberFormat(undefined, { style: "currency", currency: code })
      .formatToParts(0).find((part) => part.type === "currency")?.value || code;
  } catch { return code || "£"; }
}
function setCur(code) { if (code) SYM = symbolFor(code); }

// ─── Loader ────────────────────────────────────────────────────────────────
export const loader = async ({ request }) => {
  const { admin } = await authenticate.admin(request);

  const shopRes = await admin.graphql(`query { shop { currencyCode } }`);
  const currencyCode = (await shopRes.json()).data?.shop?.currencyCode ?? "GBP";

  const [functionRes, collectionRes, productRes] = await Promise.all([
    admin.graphql(`query { shopifyFunctions(first:25) { nodes { id title } } }`),
    admin.graphql(`query { collections(first:50) { edges { node { id title } } } }`),
    admin.graphql(`query { products(first: 50, query: "status:active") { edges { node { id title } } } }`),
  ]);

  // segments requires read_customers scope — fetch separately and fall back gracefully
  let customerSegments = [];
  try {
    const segmentRes = await admin.graphql(
      `query { segments(first:50) { edges { node { id name } } } }`
    );
    const segmentData = await segmentRes.json();
    customerSegments = segmentData.data?.segments?.edges?.map((e) => ({
      id: e.node.id, name: e.node.name,
    })) ?? [];
  } catch {
    customerSegments = [];
  }

  const functionData = await functionRes.json();
  const collectionData = await collectionRes.json();
  const productData = await productRes.json();

  const discountFunction = functionData.data.shopifyFunctions.nodes.find(
    (f) => f.title === "FlexDiscounts"
  );
  const collections = collectionData.data.collections.edges.map((e) => ({
    id: e.node.id, title: e.node.title,
  }));
  const products = productData.data.products.edges.map((e) => ({
    id: e.node.id, title: e.node.title,
  }));

  return { functionId: discountFunction?.id ?? null, collections, products, customerSegments, currencyCode };
};

// ─── Helper: resolve excluded collection → product IDs ─────────────────────
async function resolveExcludedProductIds(admin, excludedCollectionIds) {
  if (!excludedCollectionIds?.length) return [];
  const allProductIds = new Set();
  await Promise.all(
    excludedCollectionIds.map(async (collectionId) => {
      let hasNextPage = true;
      let cursor = null;
      while (hasNextPage) {
        const res = await admin.graphql(
          `query GetCollectionProducts($id: ID!, $cursor: String) {
            collection(id: $id) {
              products(first: 250, after: $cursor) {
                edges { node { id } cursor }
                pageInfo { hasNextPage }
              }
            }
          }`,
          { variables: { id: collectionId, cursor } }
        );
        const data = await res.json();
        const products = data.data?.collection?.products;
        if (!products) break;
        for (const edge of products.edges) {
          allProductIds.add(edge.node.id);
          cursor = edge.cursor;
        }
        hasNextPage = products.pageInfo.hasNextPage;
      }
    })
  );
  return [...allProductIds];
}

// ─── Action ────────────────────────────────────────────────────────────────
export const action = async ({ request }) => {
  const { admin } = await authenticate.admin(request);
  const formData = await request.formData();
  const config = JSON.parse(formData.get("config"));

  const shopRes = await admin.graphql(`query { shop { currencyCode } }`);
  const currencyCode = (await shopRes.json()).data?.shop?.currencyCode ?? "GBP";
  setCur(currencyCode);
  config.currencyCode = currencyCode;
  config.currencySymbol = SYM;

  const title = (config.title && config.title.trim()) ? config.title.trim() : buildTitle(config);

  const excludedProductIds = await resolveExcludedProductIds(
    admin, config.excludedCollectionIds || []
  );

  const response = await admin.graphql(
    `mutation CreateDiscount($discount: DiscountAutomaticAppInput!) {
      discountAutomaticAppCreate(automaticAppDiscount: $discount) {
        automaticAppDiscount { discountId }
        userErrors { field message }
      }
    }`,
    {
      variables: {
        discount: {
          title,
          functionId: config.functionId,
          startsAt: config.startDate ? new Date(config.startDate).toISOString() : new Date().toISOString(),
          endsAt: config.endDate ? new Date(config.endDate).toISOString() : null,
          discountClasses: ["PRODUCT"],
          combinesWith: {
            productDiscounts: config.combinesWith?.productDiscounts ?? true,
            orderDiscounts: config.combinesWith?.orderDiscounts ?? false,
            shippingDiscounts: config.combinesWith?.shippingDiscounts ?? false,
          },
          metafields: [{
            namespace: "fixed-price-discount",
            key: "config",
            type: "json",
            value: JSON.stringify({
              ...buildMetaConfig(config),
              excludedProductIds,
            }),
          }],
        },
      },
    }
  );

  const data = await response.json();
  const errors = data.data?.discountAutomaticAppCreate?.userErrors;
  const discountGid = data.data?.discountAutomaticAppCreate?.automaticAppDiscount?.discountId;

  if (errors?.length > 0) return { errors };
  if (discountGid) return { success: true, discountId: discountGid.split("/").pop() };
  return { success: false };
};

function buildTitle(config) {
  switch (config.discountType) {
    case "buy_x_for_y": return `Buy ${config.qty} for ${SYM}${config.totalPrice}`;
    case "fixed_price": return `Fixed Price ${SYM}${config.fixedPrice}`;
    case "percentage": return `${config.percentage}% off`;
    case "fixed_amount_off": return `${SYM}${config.amountOff} off per item`;
    case "buy_x_get_y": return `Buy ${config.buyQty} get ${config.getQty} free`;
    case "bogo": return `BOGO – Buy ${config.buyQty} get 1`;
    case "tiered_percentage": return `Volume discount`;
    case "spend_x_get_discount": return `Spend ${SYM}${config.minSpend} get ${config.percentage}% off`;
    case "free_shipping": return `Free shipping over ${SYM}${config.minSpend}`;
    case "tiered_buy_x_for_y": return `Tiered bundle deal`;
    case "gift_with_purchase": return `Free gift when you spend ${SYM}${config.minSpend}`;
    case "order_discount":
      return config.orderDiscountKind === "fixed_amount"
        ? `${SYM}${config.amountOff} off your order`
        : `${config.percentage}% off your order`;
    default: return "Discount";
  }
}

function buildMetaConfig(config) {
  return {
    active: true,
    currencyCode: config.currencyCode || "GBP",
    currencySymbol: config.currencySymbol || "£",
    combinesWith: {
      productDiscounts: config.combinesWith?.productDiscounts ?? true,
      orderDiscounts: config.combinesWith?.orderDiscounts ?? false,
      shippingDiscounts: config.combinesWith?.shippingDiscounts ?? false,
    },
    discountType: config.discountType,
    fixedPrice: parseFloat(config.fixedPrice || 0),
    buyXForY: { quantity: parseInt(config.qty || 0), price: parseFloat(config.totalPrice || 0) },
    percentage: parseFloat(config.percentage || 0),
    amountOff: parseFloat(config.amountOff || 0),
    buyQty: parseInt(config.buyQty || 1),
    getQty: parseInt(config.getQty || 1),
    getDiscount: parseFloat(config.getDiscount || 100),
    minSpend: parseFloat(config.minSpend || 0),
    tiers: config.tiers || [],
    // Product eligibility
    eligibilityType: config.eligibilityType || "collection",
    collectionId: config.collectionId,
    manualProductIds: config.manualProductIds || [],
    // Customer eligibility
    customerEligibility: config.customerEligibility || "all",
    specificCustomerEmails: config.specificCustomerEmails || [],
    customerSegmentId: config.customerSegmentId || null,
    usageLimit: config.usageLimit || null,
    onePerCustomer: config.onePerCustomer === "yes",
    // Gift with purchase
    maxSpend: config.maxSpend ? parseFloat(config.maxSpend) : null,
    giftQty: parseInt(config.giftQty || 1),
    giftDiscount: parseFloat(config.giftDiscount || 100),
    giftFixedAmount: config.giftFixedAmount ? parseFloat(config.giftFixedAmount) : null,
    giftProductId: config.giftProductId || null,
    giftVariantId: config.giftVariantId || null,
    giftProductTitle: config.giftProductTitle || null,
    repeating: config.repeating === true || config.repeating === "true",
    // Order discount
    orderDiscountKind: config.orderDiscountKind || "percentage",
    excludedCollectionIds: config.excludedCollectionIds || [],
    excludedTags: config.excludedTags || [],
  };
}

// ─── Design tokens ─────────────────────────────────────────────────────────
const C = {
  navy: "#1a3a5c", navyLight: "#f0f4f8", navyMid: "#e8eef4",
  green: "#008060", greenBorder: "#6ee7b7", greenText: "#065f46",
  border: "#e1e3e5", bg: "#f6f6f7", surface: "#ffffff",
  text: "#1a1a1a", muted: "#6b7280", faint: "#9ca3af",
  errorBg: "#fee2e2", errorBorder: "#fca5a5", errorText: "#991b1b",
  successBg: "#d1fae5", infoBg: "#eff6ff", infoBorder: "#bfdbfe", infoText: "#1e40af",
  warningBg: "#fffbeb", warningBorder: "#fcd34d", warningText: "#92400e",
};

function genCode() { return Math.random().toString(36).substr(2, 12).toUpperCase(); }

const STEPS = [
  { label: "Discount type",      sub: "Select one to create a discount" },
  { label: "Discount method",    sub: "Select a discount method" },
  { label: "Product eligibility",sub: "Choose eligible products" },
  { label: "Customer eligibility", sub: "Who can use this discount" },
  { label: "Discount values",    sub: "Define quantity and price" },
  { label: "Additional settings",sub: "Validity, limits and more" },
  { label: "Discount summary",   sub: "Review and save" },
];

// ─── Primitives ────────────────────────────────────────────────────────────
function Label({ children, htmlFor, required }) {
  return (
    <label htmlFor={htmlFor} style={{ display: "block", fontSize: 13, fontWeight: 500, color: C.text, marginBottom: 6 }}>
      {children}{required && <span style={{ color: C.errorText, marginLeft: 3 }}>*</span>}
    </label>
  );
}
function HelperText({ children }) {
  return <div style={{ fontSize: 12, color: C.muted, marginTop: 4, marginBottom: 12, lineHeight: 1.5 }}>{children}</div>;
}
function FieldError({ children }) {
  return <div style={{ fontSize: 12, color: C.errorText, marginTop: 4, fontWeight: 500 }}>⚠ {children}</div>;
}
function Inp({ id, type = "text", value, onChange, placeholder, style = {}, readOnly, min, max, step, onKeyDown, hasError }) {
  return (
    <input id={id} type={type} value={value} onChange={onChange} placeholder={placeholder}
      readOnly={readOnly} min={min} max={max} step={step} onKeyDown={onKeyDown}
      style={{ width: "100%", padding: "9px 12px", border: `0.5px solid ${hasError ? C.errorBorder : C.border}`, borderRadius: 6, fontSize: 14, color: readOnly ? C.muted : C.text, background: readOnly ? C.bg : hasError ? "#fff5f5" : C.surface, boxSizing: "border-box", outline: "none", ...style }}
      onFocus={(e) => { if (!readOnly) { e.target.style.borderColor = hasError ? C.errorBorder : C.navy; e.target.style.boxShadow = `0 0 0 3px ${hasError ? "rgba(220,38,38,0.1)" : "rgba(26,58,92,0.1)"}`; } }}
      onBlur={(e) => { e.target.style.borderColor = hasError ? C.errorBorder : C.border; e.target.style.boxShadow = "none"; }}
    />
  );
}
function Sel({ value, onChange, children, style = {}, hasError }) {
  return (
    <select value={value} onChange={onChange} style={{ width: "100%", padding: "9px 12px", border: `0.5px solid ${hasError ? C.errorBorder : C.border}`, borderRadius: 6, fontSize: 14, color: C.text, background: hasError ? "#fff5f5" : C.surface, boxSizing: "border-box", outline: "none", cursor: "pointer", ...style }}>
      {children}
    </select>
  );
}
function Box({ title, children }) {
  return (
    <div style={{ border: `0.5px solid ${C.border}`, borderRadius: 8, padding: "16px 18px", marginBottom: 16 }}>
      {title && <div style={{ fontSize: 14, fontWeight: 500, color: C.text, marginBottom: 14 }}>{title}</div>}
      {children}
    </div>
  );
}
function RadioRow({ checked, onChange, label, description }) {
  return (
    <label style={{ display: "flex", alignItems: "flex-start", gap: 10, marginBottom: 10, cursor: "pointer" }} onClick={onChange}>
      <input type="radio" readOnly checked={checked} style={{ marginTop: 2, accentColor: C.navy, cursor: "pointer" }} />
      <div>
        <div style={{ fontSize: 13, color: C.text }}>{label}</div>
        {description && <div style={{ fontSize: 12, color: C.muted, marginTop: 2, lineHeight: 1.4 }}>{description}</div>}
      </div>
    </label>
  );
}
function InfoBox({ color = "blue", title, children }) {
  const isBlue = color === "blue";
  return (
    <div style={{ background: isBlue ? C.infoBg : C.successBg, border: `0.5px solid ${isBlue ? C.infoBorder : C.greenBorder}`, borderRadius: 8, padding: "12px 14px", marginBottom: 18 }}>
      {title && <div style={{ fontSize: 13, fontWeight: 500, color: isBlue ? C.infoText : C.greenText, marginBottom: 4 }}>{title}</div>}
      <div style={{ fontSize: 12, color: isBlue ? C.infoText : C.greenText, lineHeight: 1.6 }}>{children}</div>
    </div>
  );
}
function Alert({ type, children }) {
  const isSuccess = type === "success";
  return (
    <div style={{ padding: "12px 14px", borderRadius: 8, border: `0.5px solid ${isSuccess ? C.greenBorder : C.errorBorder}`, background: isSuccess ? C.successBg : C.errorBg, marginBottom: 16, fontSize: 13, color: isSuccess ? C.greenText : C.errorText }}>
      {children}
    </div>
  );
}
function BtnRow({ onBack, onNext, onSave, isLoading, nextLabel = "Next" }) {
  return (
    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: 24, paddingTop: 16, borderTop: `0.5px solid ${C.border}` }}>
      <button onClick={onBack} style={{ padding: "10px 24px", background: C.surface, color: C.text, border: `0.5px solid ${C.border}`, borderRadius: 6, fontSize: 14, cursor: "pointer" }}>Back</button>
      {onSave ? (
        <button onClick={onSave} disabled={isLoading} style={{ padding: "10px 24px", background: isLoading ? "#86b5a8" : C.green, color: "#fff", border: "none", borderRadius: 6, fontSize: 14, fontWeight: 500, cursor: isLoading ? "not-allowed" : "pointer", display: "flex", alignItems: "center", gap: 8 }}>
          {isLoading && <svg width="14" height="14" viewBox="0 0 14 14" fill="none" style={{ animation: "spin 0.8s linear infinite" }}><circle cx="7" cy="7" r="5.5" stroke="rgba(255,255,255,0.4)" strokeWidth="2" /><path d="M7 1.5A5.5 5.5 0 0 1 12.5 7" stroke="white" strokeWidth="2" strokeLinecap="round" /></svg>}
          {isLoading ? "Saving…" : "Save discount"}
        </button>
      ) : (
        <button onClick={onNext} style={{ padding: "10px 24px", background: C.navy, color: "#fff", border: "none", borderRadius: 6, fontSize: 14, fontWeight: 500, cursor: "pointer" }}>{nextLabel}</button>
      )}
    </div>
  );
}
function TagInput({ tags, onAdd, onRemove, placeholder }) {
  const [input, setInput] = useState("");
  const commit = () => {
    const val = input.trim().toLowerCase();
    if (val && !tags.includes(val)) onAdd(val);
    setInput("");
  };
  return (
    <div>
      <div style={{ display: "flex", gap: 8, marginBottom: 8 }}>
        <Inp value={input} onChange={(e) => setInput(e.target.value)} placeholder={placeholder} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); commit(); } }} style={{ marginBottom: 0 }} />
        <button onClick={commit} style={{ padding: "9px 14px", background: C.surface, border: `0.5px solid ${C.border}`, borderRadius: 6, fontSize: 13, cursor: "pointer", whiteSpace: "nowrap", color: C.navy, fontWeight: 500 }}>Add</button>
      </div>
      {tags.length > 0 && (
        <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
          {tags.map((tag) => (
            <span key={tag} style={{ display: "inline-flex", alignItems: "center", gap: 4, padding: "3px 10px", background: C.navyLight, border: `0.5px solid ${C.infoBorder}`, borderRadius: 20, fontSize: 12, color: C.navy, fontWeight: 500 }}>
              {tag}
              <button onClick={() => onRemove(tag)} style={{ background: "none", border: "none", cursor: "pointer", color: C.muted, fontSize: 14, lineHeight: 1, padding: 0, marginLeft: 2 }}>×</button>
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

// ─── Gift product picker ───────────────────────────────────────────────────
function GiftProductPicker({ giftProductId, giftVariantId, giftProductTitle, onSelect, onClear }) {
  const openPicker = () => {
    try {
      const shopify = window?.shopify;
      if (shopify?.resourcePicker) {
        shopify.resourcePicker({ type: "product", multiple: false }).then((selection) => {
          if (selection?.length) {
            const product = selection[0];
            const variant = product.variants?.[0];
            onSelect({ giftProductId: product.id, giftVariantId: variant?.id || null, giftProductTitle: product.title, giftProductPrice: variant?.price || null });
          }
        });
      } else {
        const gid = window.prompt("Enter the product GID (e.g. gid://shopify/Product/12345):");
        if (gid?.trim()) onSelect({ giftProductId: gid.trim(), giftVariantId: null, giftProductTitle: gid.trim().split("/").pop(), giftProductPrice: null });
      }
    } catch {
      const gid = window.prompt("Enter the product GID (e.g. gid://shopify/Product/12345):");
      if (gid?.trim()) onSelect({ giftProductId: gid.trim(), giftVariantId: null, giftProductTitle: gid.trim().split("/").pop(), giftProductPrice: null });
    }
  };
  const hasProduct = !!(giftProductId || giftVariantId);
  return (
    <div style={{ marginBottom: 16 }}>
      <Label>Gift product (optional)</Label>
      {hasProduct ? (
        <div style={{ display: "flex", alignItems: "center", gap: 10, padding: "10px 14px", background: C.navyLight, border: `0.5px solid ${C.navy}`, borderRadius: 8 }}>
          <span style={{ fontSize: 20 }}>🎁</span>
          <div style={{ flex: 1 }}>
            <div style={{ fontSize: 13, fontWeight: 600, color: C.navy }}>{giftProductTitle || "Selected product"}</div>
            <div style={{ fontSize: 11, color: C.muted, fontFamily: "monospace", marginTop: 2 }}>{(giftVariantId || giftProductId || "").split("/").slice(-2).join("/")}</div>
          </div>
          <button onClick={onClear} style={{ padding: "5px 12px", background: C.errorBg, color: C.errorText, border: `0.5px solid ${C.errorBorder}`, borderRadius: 6, fontSize: 12, cursor: "pointer" }}>Remove</button>
          <button onClick={openPicker} style={{ padding: "5px 12px", background: C.surface, color: C.text, border: `0.5px solid ${C.border}`, borderRadius: 6, fontSize: 12, cursor: "pointer" }}>Change</button>
        </div>
      ) : (
        <button onClick={openPicker} style={{ display: "flex", alignItems: "center", gap: 8, padding: "10px 16px", background: C.surface, border: `0.5px dashed ${C.border}`, borderRadius: 8, fontSize: 13, cursor: "pointer", color: C.navy, width: "100%" }}>
          <span style={{ fontSize: 18 }}>＋</span>
          <span>Select a specific gift product</span>
        </button>
      )}
      <HelperText>Leave blank to automatically discount the cheapest eligible item.</HelperText>
    </div>
  );
}

// ─── Sidebar ───────────────────────────────────────────────────────────────
function Sidebar({ step, setStep }) {
  return (
    <div style={{ width: 260, minWidth: 260, background: C.surface, borderRight: `0.5px solid ${C.border}`, display: "flex", flexDirection: "column" }}>
      <div style={{ fontSize: 11, fontWeight: 600, color: C.faint, textTransform: "uppercase", letterSpacing: "0.08em", padding: "16px 20px 12px", borderBottom: `0.5px solid ${C.border}` }}>Create discount</div>
      <div style={{ padding: "8px 12px", flex: 1 }}>
        {STEPS.map((s, i) => {
          const isDone = i < step, isActive = i === step, isDisabled = i > step;
          return (
            <div key={i} onClick={() => !isDisabled && setStep(i)}
              style={{ display: "flex", alignItems: "center", gap: 12, padding: "10px 12px", borderRadius: 6, cursor: isDisabled ? "default" : "pointer", background: isActive ? C.navyLight : "transparent", marginBottom: 2, opacity: isDisabled ? 0.45 : 1, transition: "background 0.15s" }}
              onMouseEnter={(e) => { if (!isDisabled && !isActive) e.currentTarget.style.background = C.navyMid; }}
              onMouseLeave={(e) => { if (!isActive) e.currentTarget.style.background = "transparent"; }}>
              <div style={{ width: 26, height: 26, minWidth: 26, borderRadius: "50%", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 12, fontWeight: 600, background: isDone ? C.green : isActive ? C.navy : "transparent", border: `1.5px solid ${isDone ? C.green : isActive ? C.navy : C.border}`, color: isDone || isActive ? "#fff" : C.faint }}>
                {isDone ? <svg width="12" height="12" viewBox="0 0 12 12" fill="none"><path d="M2 6L4.5 8.5L10 3" stroke="white" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" /></svg> : i + 1}
              </div>
              <div>
                <div style={{ fontSize: 13, fontWeight: isActive ? 600 : 500, color: isActive ? C.navy : isDone ? C.text : C.muted }}>{s.label}</div>
                <div style={{ fontSize: 11, color: C.faint, marginTop: 1 }}>{s.sub}</div>
              </div>
            </div>
          );
        })}
      </div>
      <div style={{ padding: "12px 20px 20px", borderTop: `0.5px solid ${C.border}` }}>
        <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 6 }}>
          <span style={{ fontSize: 11, color: C.faint }}>Progress</span>
          <span style={{ fontSize: 11, color: C.faint, fontWeight: 500 }}>Step {step + 1} of {STEPS.length}</span>
        </div>
        <div style={{ height: 4, background: C.border, borderRadius: 2, overflow: "hidden" }}>
          <div style={{ height: "100%", width: `${((step + 1) / STEPS.length) * 100}%`, background: C.navy, borderRadius: 2, transition: "width 0.3s ease" }} />
        </div>
      </div>
    </div>
  );
}

// ─── Step 0: Type ──────────────────────────────────────────────────────────
function Step0({ discountType, setDiscountType, onNext }) {
  const types = [
    { key: "buy_x_for_y",         icon: "🏷️", title: "Buy X for Y",          description: "Fixed total price for a set number of items.",   badge: "Popular",  bc: ["#d1fae5","#065f46","#6ee7b7"] },
    { key: "fixed_price",          icon: "⚓",  title: "Fixed price per item", description: `Every eligible item always costs exactly ${SYM}X.`,   badge: "Simple",   bc: ["#eff6ff","#1e40af","#bfdbfe"] },
    { key: "percentage",           icon: "💯", title: "Percentage off",        description: "Apply X% off to all eligible products.",         badge: "Common",   bc: ["#fef9c3","#854d0e","#fde047"] },
    { key: "fixed_amount_off",     icon: "💷", title: "Fixed amount off",      description: `Take ${SYM}X off each eligible item.`,               badge: "",         bc: [] },
    { key: "buy_x_get_y",          icon: "🎁", title: "Buy X get Y free",      description: "Buy X items, get Y free or discounted.",        badge: "BXGY",     bc: ["#fae8ff","#7e22ce","#d8b4fe"] },
    { key: "bogo",                 icon: "2️⃣", title: "BOGO",                  description: "Buy one get one free or at a percentage off.",  badge: "BOGO",     bc: ["#fae8ff","#7e22ce","#d8b4fe"] },
    { key: "tiered_percentage",    icon: "📊", title: "Volume / Tiered",       description: "Buy more, save more — tiered % off.",           badge: "Tiered",   bc: ["#fff7ed","#9a3412","#fed7aa"] },
    { key: "spend_x_get_discount", icon: "🛒", title: "Spend X get % off",     description: `Spend ${SYM}X or more to unlock a discount.`,        badge: "",         bc: [] },
    { key: "free_shipping",        icon: "🚚", title: "Free shipping",          description: `Free shipping when cart exceeds ${SYM}X.`,           badge: "",         bc: [] },
    { key: "tiered_buy_x_for_y",  icon: "🎯", title: "Tiered Buy X for Y",    description: `Multiple bundle tiers — buy 3 for ${SYM}30.`,        badge: "Advanced", bc: [C.navyLight, C.navy, C.infoBorder] },
    { key: "gift_with_purchase",   icon: "🎀", title: "Gift with Purchase",     description: `Spend ${SYM}X or more and receive a free item.`,     badge: "Gift",     bc: ["#fdf4ff","#7e22ce","#e9d5ff"] },
    { key: "order_discount",       icon: "🧾", title: "Order Discount",         description: `% or ${SYM} off whole order with exclusions.`,       badge: "New",      bc: ["#fef9c3","#854d0e","#fde047"] },
  ];
  return (
    <div style={{ background: C.surface, border: `0.5px solid ${C.border}`, borderRadius: 10, padding: "24px 28px" }}>
      <div style={{ fontSize: 16, fontWeight: 600, color: C.text, marginBottom: 4 }}>Discount type</div>
      <div style={{ fontSize: 13, color: C.muted, marginBottom: 20 }}>Select the type of discount you want to create</div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: 10, marginBottom: 24 }}>
        {types.map((t) => {
          const isActive = discountType === t.key;
          return (
            <div key={t.key} onClick={() => setDiscountType(t.key)}
              style={{ background: isActive ? C.navyLight : C.surface, border: `${isActive ? "2px" : "0.5px"} solid ${isActive ? C.navy : C.border}`, borderRadius: 10, padding: "14px 14px 12px", cursor: "pointer", display: "flex", flexDirection: "column", gap: 6, transition: "border-color 0.15s, background 0.15s" }}
              onMouseEnter={(e) => { if (!isActive) e.currentTarget.style.borderColor = "#94a3b8"; }}
              onMouseLeave={(e) => { if (!isActive) e.currentTarget.style.borderColor = C.border; }}>
              <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between" }}>
                <span style={{ fontSize: 22, lineHeight: 1 }}>{t.icon}</span>
                <div style={{ width: 14, height: 14, borderRadius: "50%", border: `2px solid ${isActive ? C.navy : C.border}`, background: isActive ? C.navy : "transparent", flexShrink: 0, display: "flex", alignItems: "center", justifyContent: "center" }}>
                  {isActive && <div style={{ width: 5, height: 5, borderRadius: "50%", background: "#fff" }} />}
                </div>
              </div>
              <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 5 }}>
                <span style={{ fontSize: 13, fontWeight: 600, color: isActive ? C.navy : C.text, lineHeight: 1.3 }}>{t.title}</span>
                {t.badge && <span style={{ fontSize: 9, fontWeight: 600, textTransform: "uppercase", letterSpacing: "0.05em", padding: "2px 7px", borderRadius: 20, background: t.bc[0] || C.bg, color: t.bc[1] || C.muted, border: `0.5px solid ${t.bc[2] || C.border}`, whiteSpace: "nowrap" }}>{t.badge}</span>}
              </div>
              <p style={{ fontSize: 11, color: C.muted, margin: 0, lineHeight: 1.45 }}>{t.description}</p>
            </div>
          );
        })}
      </div>
      <div style={{ display: "flex", justifyContent: "flex-end", paddingTop: 16, borderTop: `0.5px solid ${C.border}` }}>
        <button onClick={onNext} style={{ padding: "10px 24px", background: C.navy, color: "#fff", border: "none", borderRadius: 6, fontSize: 14, fontWeight: 500, cursor: "pointer" }}>Next</button>
      </div>
    </div>
  );
}

// ─── Step 1: Method ────────────────────────────────────────────────────────
function Step1({ method, setMethod, code, setCode, usageLimit, setUsageLimit, onePerCustomer, setOnePerCustomer, title, setTitle, onNext, onBack, errors = {} }) {
  return (
    <div style={{ background: C.surface, border: `0.5px solid ${C.border}`, borderRadius: 10, padding: "24px 28px" }}>
      <div style={{ fontSize: 16, fontWeight: 600, color: C.text, marginBottom: 4 }}>Discount method</div>
      <div style={{ fontSize: 13, color: C.muted, marginBottom: 20 }}>How should the discount be applied?</div>

      {method === "automatic" && (
        <Box title="Discount title">
          <Label htmlFor="discountTitle">Title</Label>
          <Inp id="discountTitle" value={title} onChange={(e) => setTitle(e.target.value)} placeholder={`e.g. Summer Sale 10% off, Free Gift on ${SYM}50+`} />
          <HelperText>Customers will see this in their cart and at checkout. Leave blank to auto-generate.</HelperText>
        </Box>
      )}

      <Box title="Application method">
        <RadioRow checked={method === "automatic"} onChange={() => setMethod("automatic")} label="Automatic discount" description="Applied automatically at checkout — no code needed." />
        <RadioRow checked={method === "code"} onChange={() => setMethod("code")} label="Discount code" description="Shoppers enter this code at checkout to receive the discount." />
        {method === "code" && (
          <div style={{ marginTop: 12, paddingTop: 12, borderTop: `0.5px solid ${C.border}` }}>
            <Label htmlFor="discountCode" required>Discount code</Label>
            <div style={{ display: "flex", gap: 8 }}>
              <Inp id="discountCode" value={code} onChange={(e) => setCode(e.target.value)} style={{ marginBottom: 0 }} hasError={!!errors.code} />
              <button onClick={() => setCode(genCode())} style={{ padding: "9px 14px", background: C.surface, border: `0.5px solid ${C.border}`, borderRadius: 6, fontSize: 13, cursor: "pointer", whiteSpace: "nowrap", color: C.text }}>Generate</button>
            </div>
            {errors.code && <FieldError>{errors.code}</FieldError>}
          </div>
        )}
      </Box>

      <Box title="Usage limit">
        <Label htmlFor="usageLimit">Maximum uses (leave blank for unlimited)</Label>
        <Inp id="usageLimit" type="number" value={usageLimit} onChange={(e) => setUsageLimit(e.target.value)} placeholder="e.g. 100" min="1" />
        <HelperText>Leave blank to allow unlimited use.</HelperText>
        <Label>One use per customer</Label>
        <RadioRow checked={onePerCustomer === "no"} onChange={() => setOnePerCustomer("no")} label="No — customers can use this multiple times" />
        <RadioRow checked={onePerCustomer === "yes"} onChange={() => setOnePerCustomer("yes")} label="Yes — limit to once per customer" description="Customers must be logged in." />
      </Box>

      <BtnRow onBack={onBack} onNext={onNext} />
    </div>
  );
}

// ─── Step 2: Product eligibility ───────────────────────────────────────────
function Step2({ discountType, collections, products, collectionId, setCollectionId, eligibilityType, setEligibilityType, manualProductIds, setManualProductIds, onNext, onBack, errors = {} }) {
  const toggleProduct = (id) =>
    setManualProductIds((prev) => prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]);

  if (discountType === "order_discount") {
    return (
      <div style={{ background: C.surface, border: `0.5px solid ${C.border}`, borderRadius: 10, padding: "24px 28px" }}>
        <div style={{ fontSize: 16, fontWeight: 600, color: C.text, marginBottom: 4 }}>Product eligibility</div>
        <InfoBox color="blue" title="Order-level discount">
          This discount applies to <strong>all products</strong> in the cart.
          You will configure which collections and tags to <strong>exclude</strong> in the discount values step.
        </InfoBox>
        <BtnRow onBack={onBack} onNext={onNext} />
      </div>
    );
  }

  return (
    <div style={{ background: C.surface, border: `0.5px solid ${C.border}`, borderRadius: 10, padding: "24px 28px" }}>
      <div style={{ fontSize: 16, fontWeight: 600, color: C.text, marginBottom: 4 }}>Product eligibility</div>
      <div style={{ fontSize: 13, color: C.muted, marginBottom: 20 }}>Choose which products this discount applies to</div>

      <Box title="Eligible products">
        {/* Option 1: By collection */}
        <RadioRow
          checked={eligibilityType === "collection"}
          onChange={() => setEligibilityType("collection")}
          label="Products in a specific collection"
          description="All products in the selected collection will be eligible."
        />
        {eligibilityType === "collection" && (
          <div style={{ paddingLeft: 26, marginBottom: 12, paddingTop: 4 }}>
            <Label required>Select collection</Label>
            <Sel value={collectionId} onChange={(e) => setCollectionId(e.target.value)} hasError={!!errors.collectionId}>
              <option value="">— Select a collection —</option>
              {collections.map((c) => <option key={c.id} value={c.id}>{c.title}</option>)}
            </Sel>
            {errors.collectionId && <FieldError>{errors.collectionId}</FieldError>}
            <HelperText>Only products in this collection will receive the discount.</HelperText>
          </div>
        )}

        {/* Option 2: Manual products */}
        <RadioRow
          checked={eligibilityType === "manual_products"}
          onChange={() => setEligibilityType("manual_products")}
          label="Select products manually"
          description="Choose specific products to include in this discount."
        />
        {eligibilityType === "manual_products" && (
          <div style={{ paddingLeft: 26, marginBottom: 12, paddingTop: 4 }}>
            {errors.manualProductIds && <FieldError>{errors.manualProductIds}</FieldError>}
            <div style={{ display: "flex", flexDirection: "column", gap: 6, maxHeight: 260, overflowY: "auto", border: `0.5px solid ${errors.manualProductIds ? C.errorBorder : C.border}`, borderRadius: 6, padding: "8px 10px", marginTop: 8 }}>
              {products.map((p) => {
                const checked = manualProductIds.includes(p.id);
                return (
                  <label key={p.id} style={{ display: "flex", alignItems: "center", gap: 10, cursor: "pointer", padding: "7px 10px", borderRadius: 6, background: checked ? C.navyLight : "transparent", border: `0.5px solid ${checked ? C.navy : "transparent"}`, transition: "all 0.15s" }}>
                    <input type="checkbox" checked={checked} onChange={() => toggleProduct(p.id)} style={{ accentColor: C.navy, cursor: "pointer" }} />
                    <span style={{ fontSize: 13, color: checked ? C.navy : C.text, fontWeight: checked ? 600 : 400 }}>{p.title}</span>
                  </label>
                );
              })}
              {products.length === 0 && <div style={{ fontSize: 13, color: C.muted, padding: 8 }}>No products found.</div>}
            </div>
            {manualProductIds.length > 0 && (
              <div style={{ marginTop: 8, fontSize: 12, color: C.muted }}>{manualProductIds.length} product{manualProductIds.length !== 1 ? "s" : ""} selected</div>
            )}
            <HelperText>Select one or more products to apply the discount to.</HelperText>
          </div>
        )}
      </Box>

      <BtnRow onBack={onBack} onNext={onNext} />
    </div>
  );
}

// ─── Step 3: Customer eligibility ─────────────────────────────────────────
function Step3({ customerEligibility, setCustomerEligibility, specificCustomerEmails, setSpecificCustomerEmails, customerSegmentId, setCustomerSegmentId, customerSegments, onNext, onBack, errors = {} }) {
  return (
    <div style={{ background: C.surface, border: `0.5px solid ${C.border}`, borderRadius: 10, padding: "24px 28px" }}>
      <div style={{ fontSize: 16, fontWeight: 600, color: C.text, marginBottom: 4 }}>Customer eligibility</div>
      <div style={{ fontSize: 13, color: C.muted, marginBottom: 20 }}>Who can use this discount?</div>

      <Box title="Customer eligibility">
        <RadioRow
          checked={customerEligibility === "all"}
          onChange={() => setCustomerEligibility("all")}
          label="All customers"
          description="This discount applies to everyone."
        />

        <RadioRow
          checked={customerEligibility === "specific_customers"}
          onChange={() => setCustomerEligibility("specific_customers")}
          label="Specific customers"
          description="Only listed customers (by email) can use this discount."
        />
        {customerEligibility === "specific_customers" && (
          <div style={{ paddingLeft: 26, marginBottom: 8 }}>
            <Label required>Customer emails</Label>
            <CustomerSearch
              selectedEmails={specificCustomerEmails}
              onAdd={(email) => setSpecificCustomerEmails((prev) => [...prev, email])}
              onRemove={(email) => setSpecificCustomerEmails((prev) => prev.filter((e) => e !== email))}
            />
            {errors.specificCustomerEmails && <FieldError>{errors.specificCustomerEmails}</FieldError>}
            <HelperText>Enter customer email addresses and press Enter or click Add.</HelperText>
          </div>
        )}

        <RadioRow
          checked={customerEligibility === "customer_segment"}
          onChange={() => setCustomerEligibility("customer_segment")}
          label="Customer segment"
          description="Only customers in a selected segment will qualify."
        />
        {customerEligibility === "customer_segment" && (
          <div style={{ paddingLeft: 26, marginBottom: 8 }}>
            {customerSegments.length === 0 ? (
              <div style={{ padding: "10px 14px", background: C.warningBg, border: `0.5px solid ${C.warningBorder}`, borderRadius: 8, fontSize: 12, color: C.warningText, lineHeight: 1.6 }}>
                ⚠ Customer segments are unavailable. Add <strong>read_customers</strong> scope to your <code>shopify.app.toml</code> and redeploy to enable this feature.
              </div>
            ) : (
              <>
                <Label required>Select segment</Label>
                <Sel value={customerSegmentId} onChange={(e) => setCustomerSegmentId(e.target.value)} hasError={!!errors.customerSegmentId}>
                  <option value="">— Select a customer segment —</option>
                  {customerSegments.map((seg) => (
                    <option key={seg.id} value={seg.id}>{seg.name}</option>
                  ))}
                </Sel>
                {errors.customerSegmentId && <FieldError>{errors.customerSegmentId}</FieldError>}
              </>
            )}
          </div>
        )}
      </Box>

      <BtnRow onBack={onBack} onNext={onNext} />
    </div>
  );
}

// ─── Step 4: Discount values ───────────────────────────────────────────────
function Step4({
  discountType,
  qty, setQty, totalPrice, setTotalPrice,
  fixedPrice, setFixedPrice,
  percentage, setPercentage,
  amountOff, setAmountOff,
  buyQty, setBuyQty, getQty, setGetQty, getDiscount, setGetDiscount,
  minSpend, setMinSpend,
  tiers, setTiers,
  maxSpend, setMaxSpend,
  giftQty, setGiftQty, giftDiscount, setGiftDiscount,
  giftFixedAmount, setGiftFixedAmount,
  giftProductId, giftVariantId, giftProductTitle,
  onSelectGiftProduct, onClearGiftProduct,
  repeating, setRepeating,
  orderDiscountKind, setOrderDiscountKind,
  excludedCollectionIds, setExcludedCollectionIds,
  excludedTags, setExcludedTags,
  collections,
  onNext, onBack,
  errors = {},
}) {
  const addTier = () => setTiers([...tiers, { minQty: "", percentage: "", minProducts: "", fixedPrice: "" }]);
  const updateTier = (i, f, v) => { const t = [...tiers]; t[i][f] = v; setTiers(t); };
  const removeTier = (i) => setTiers(tiers.filter((_, idx) => idx !== i));
  const toggleColl = (id) => setExcludedCollectionIds((prev) => prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]);

  return (
    <div style={{ background: C.surface, border: `0.5px solid ${C.border}`, borderRadius: 10, padding: "24px 28px" }}>
      <div style={{ fontSize: 16, fontWeight: 600, color: C.text, marginBottom: 4 }}>Discount values</div>
      <div style={{ fontSize: 13, color: C.muted, marginBottom: 20 }}>Set the values for your discount</div>

      {discountType === "fixed_price" && (<><InfoBox color="blue" title="How it works">Each eligible product costs exactly <strong>{SYM}{fixedPrice || "X"}</strong>.</InfoBox><Label required>Fixed price per item {SYM}</Label><Inp type="number" min="0.01" step="0.01" value={fixedPrice} onChange={(e) => setFixedPrice(e.target.value)} placeholder="e.g. 9.99" style={{ maxWidth: 220 }} hasError={!!errors.fixedPrice} />{errors.fixedPrice && <FieldError>{errors.fixedPrice}</FieldError>}<HelperText>Each eligible product will cost exactly this price</HelperText></>)}

      {discountType === "buy_x_for_y" && (<><InfoBox color="blue" title="How it works">Customer adds <strong>{qty || "X"}</strong> items → pays <strong>{SYM}{totalPrice || "Y"} total</strong>.</InfoBox><div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 16 }}><div><Label required>Bundle quantity (X)</Label><Inp type="number" min="1" value={qty} onChange={(e) => setQty(e.target.value)} placeholder="e.g. 3" hasError={!!errors.qty} />{errors.qty && <FieldError>{errors.qty}</FieldError>}<HelperText>Minimum eligible items in cart</HelperText></div><div><Label required>Bundle price {SYM} (Y)</Label><Inp type="number" min="0.01" step="0.01" value={totalPrice} onChange={(e) => setTotalPrice(e.target.value)} placeholder="e.g. 40.00" hasError={!!errors.totalPrice} />{errors.totalPrice && <FieldError>{errors.totalPrice}</FieldError>}<HelperText>Total customer pays for all X items</HelperText></div></div></>)}

      {discountType === "percentage" && (<><InfoBox color="blue" title="How it works"><strong>{percentage || "X"}%</strong> off each eligible product.</InfoBox><Label required>Discount percentage (%)</Label><Inp type="number" min="1" max="100" value={percentage} onChange={(e) => setPercentage(e.target.value)} placeholder="e.g. 20" style={{ maxWidth: 180 }} hasError={!!errors.percentage} />{errors.percentage && <FieldError>{errors.percentage}</FieldError>}<HelperText>1–100</HelperText></>)}

      {discountType === "fixed_amount_off" && (<><InfoBox color="blue" title="How it works"><strong>{SYM}{amountOff || "X"}</strong> off each eligible item.</InfoBox><Label required>Amount off per item {SYM}</Label><Inp type="number" min="0.01" step="0.01" value={amountOff} onChange={(e) => setAmountOff(e.target.value)} placeholder="e.g. 5.00" style={{ maxWidth: 220 }} hasError={!!errors.amountOff} />{errors.amountOff && <FieldError>{errors.amountOff}</FieldError>}<HelperText>Fixed discount per item</HelperText></>)}

      {discountType === "buy_x_get_y" && (<><InfoBox color="blue" title="How it works">Buy <strong>{buyQty || "X"}</strong>, get <strong>{getQty || "Y"}</strong> at <strong>{getDiscount || 100}% off</strong>.</InfoBox><div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 16 }}><div><Label required>Buy quantity (X)</Label><Inp type="number" min="1" value={buyQty} onChange={(e) => setBuyQty(e.target.value)} placeholder="2" hasError={!!errors.buyQty} />{errors.buyQty && <FieldError>{errors.buyQty}</FieldError>}</div><div><Label required>Get quantity (Y)</Label><Inp type="number" min="1" value={getQty} onChange={(e) => setGetQty(e.target.value)} placeholder="1" hasError={!!errors.getQty} />{errors.getQty && <FieldError>{errors.getQty}</FieldError>}</div><div><Label>Discount on Y (%)</Label><Inp type="number" min="1" max="100" value={getDiscount} onChange={(e) => setGetDiscount(e.target.value)} placeholder="100" /><HelperText>100 = free</HelperText></div></div></>)}

      {discountType === "bogo" && (<><InfoBox color="blue" title="How it works">Buy <strong>{buyQty || "1"}</strong>, get 1 at <strong>{getDiscount || 100}% off</strong>.</InfoBox><div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 16 }}><div><Label required>Buy quantity</Label><Inp type="number" min="1" value={buyQty} onChange={(e) => setBuyQty(e.target.value)} placeholder="1" hasError={!!errors.buyQty} />{errors.buyQty && <FieldError>{errors.buyQty}</FieldError>}</div><div><Label>Discount on 2nd item (%)</Label><Inp type="number" min="1" max="100" value={getDiscount} onChange={(e) => setGetDiscount(e.target.value)} placeholder="100" /><HelperText>100 = free, 50 = half price</HelperText></div></div></>)}

      {discountType === "tiered_percentage" && (<><InfoBox color="blue" title="How it works">Different % off based on quantity in cart.</InfoBox>{tiers.map((tier, i) => (<div key={i} style={{ display: "grid", gridTemplateColumns: "1fr 1fr auto", gap: 12, marginBottom: 10, alignItems: "flex-end" }}><div><Label required>Min qty</Label><Inp type="number" min="1" value={tier.minQty} onChange={(e) => updateTier(i, "minQty", e.target.value)} placeholder="5" /></div><div><Label required>Discount (%)</Label><Inp type="number" min="1" max="100" value={tier.percentage} onChange={(e) => updateTier(i, "percentage", e.target.value)} placeholder="10" /></div>{tiers.length > 1 && <button onClick={() => removeTier(i)} style={{ padding: "9px 12px", background: C.errorBg, color: C.errorText, border: `0.5px solid ${C.errorBorder}`, borderRadius: 6, cursor: "pointer" }}>✕</button>}</div>))}<button onClick={addTier} style={{ padding: "8px 16px", background: C.surface, border: `0.5px solid ${C.border}`, borderRadius: 6, fontSize: 13, cursor: "pointer", color: C.navy }}>+ Add tier</button></>)}

      {discountType === "spend_x_get_discount" && (<><InfoBox color="blue" title="How it works">Cart reaches <strong>{SYM}{minSpend || "X"}</strong> → <strong>{percentage || "Y"}%</strong> off.</InfoBox><div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 16 }}><div><Label required>Minimum spend {SYM}</Label><Inp type="number" min="0.01" step="0.01" value={minSpend} onChange={(e) => setMinSpend(e.target.value)} placeholder="50" hasError={!!errors.minSpend} />{errors.minSpend && <FieldError>{errors.minSpend}</FieldError>}<HelperText>Cart must reach this total</HelperText></div><div><Label required>Discount (%)</Label><Inp type="number" min="1" max="100" value={percentage} onChange={(e) => setPercentage(e.target.value)} placeholder="15" hasError={!!errors.percentage} />{errors.percentage && <FieldError>{errors.percentage}</FieldError>}</div></div></>)}

      {discountType === "free_shipping" && (<><InfoBox color="blue" title="How it works">Free shipping when cart reaches <strong>{SYM}{minSpend || "X"}</strong>.</InfoBox><Label required>Minimum order total {SYM}</Label><Inp type="number" min="0.01" step="0.01" value={minSpend} onChange={(e) => setMinSpend(e.target.value)} placeholder="30" style={{ maxWidth: 220 }} hasError={!!errors.minSpend} />{errors.minSpend && <FieldError>{errors.minSpend}</FieldError>}<HelperText>Free shipping applies when cart reaches this amount</HelperText></>)}

      {discountType === "tiered_buy_x_for_y" && (<><InfoBox color="blue" title="How it works">Multiple bundle tiers — e.g. Buy 3 for {SYM}30, Buy 5 for {SYM}45.</InfoBox>{tiers.map((tier, i) => (<div key={i} style={{ display: "grid", gridTemplateColumns: "1fr 1fr auto", gap: 12, marginBottom: 10, alignItems: "flex-end" }}><div><Label required>Bundle quantity</Label><Inp type="number" min="1" value={tier.minProducts} onChange={(e) => updateTier(i, "minProducts", e.target.value)} placeholder="3" /></div><div><Label required>Bundle price {SYM}</Label><Inp type="number" min="0.01" step="0.01" value={tier.fixedPrice} onChange={(e) => updateTier(i, "fixedPrice", e.target.value)} placeholder="30" /></div>{tiers.length > 1 && <button onClick={() => removeTier(i)} style={{ padding: "9px 12px", background: C.errorBg, color: C.errorText, border: `0.5px solid ${C.errorBorder}`, borderRadius: 6, cursor: "pointer" }}>✕</button>}</div>))}<button onClick={addTier} style={{ padding: "8px 16px", background: C.surface, border: `0.5px solid ${C.border}`, borderRadius: 6, fontSize: 13, cursor: "pointer", color: C.navy }}>+ Add tier</button></>)}

      {discountType === "gift_with_purchase" && (
        <>
          <InfoBox color="blue" title="How it works">
            When the customer's eligible spend is between <strong>{SYM}{minSpend || "X"}</strong>{maxSpend ? ` and ${SYM}${maxSpend}` : "+"}, the cheapest eligible item (or selected gift product) becomes <strong>{giftDiscount === "100" || giftDiscount === 100 ? "free" : `${giftDiscount}% off`}</strong>.{repeating && ` Repeats every ${SYM}${minSpend || "X"} spent.`}
          </InfoBox>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 16, marginBottom: 16 }}>
            <div><Label required htmlFor="minSpendGift">Minimum spend to qualify {SYM}</Label><Inp id="minSpendGift" type="number" min="0.01" step="0.01" value={minSpend} onChange={(e) => setMinSpend(e.target.value)} placeholder="e.g. 100" hasError={!!errors.minSpend} />{errors.minSpend && <FieldError>{errors.minSpend}</FieldError>}<HelperText>Cart total needed to unlock the free gift</HelperText></div>
            <div><Label htmlFor="maxSpendGift">Maximum spend to qualify {SYM} (optional)</Label><Inp id="maxSpendGift" type="number" min="0.01" step="0.01" value={maxSpend} onChange={(e) => setMaxSpend(e.target.value)} placeholder="e.g. 200" /><HelperText>Leave blank for no upper limit</HelperText></div>
          </div>
          <div style={{ marginBottom: 16 }}><Label htmlFor="giftQtyField">Number of free gifts</Label><Inp id="giftQtyField" type="number" min="1" value={giftQty} onChange={(e) => setGiftQty(e.target.value)} placeholder="e.g. 1" style={{ maxWidth: 180 }} /><HelperText>How many items become free/discounted</HelperText></div>
          <Box title="Gift discount value">
            <RadioRow checked={giftFixedAmount === ""} onChange={() => setGiftFixedAmount("")} label="Percentage off the gift" description="e.g. 100% = completely free, 50% = half price" />
            {giftFixedAmount === "" && <div style={{ paddingLeft: 26, marginBottom: 10 }}><Inp type="number" min="1" max="100" value={giftDiscount} onChange={(e) => setGiftDiscount(e.target.value)} placeholder="100" style={{ maxWidth: 160 }} /></div>}
            <RadioRow checked={giftFixedAmount !== ""} onChange={() => setGiftFixedAmount("0")} label={`Fixed amount off the gift (${SYM})`} description={`e.g. ${SYM}5 off the gift item's price`} />
            {giftFixedAmount !== "" && <div style={{ paddingLeft: 26, marginBottom: 10 }}><Inp type="number" min="0.01" step="0.01" value={giftFixedAmount} onChange={(e) => setGiftFixedAmount(e.target.value)} placeholder="e.g. 5.00" style={{ maxWidth: 180 }} /></div>}
          </Box>
          <GiftProductPicker giftProductId={giftProductId} giftVariantId={giftVariantId} giftProductTitle={giftProductTitle} onSelect={onSelectGiftProduct} onClear={onClearGiftProduct} />
          <Box title="Repeating gifts">
            <RadioRow checked={!repeating} onChange={() => setRepeating(false)} label="One gift per order" description="Customer gets the gift once, regardless of spend." />
            <RadioRow checked={!!repeating} onChange={() => setRepeating(true)} label={`Repeat every ${SYM}${minSpend || "X"} spent`} description="Spend double → get 2 free gifts." />
          </Box>
        </>
      )}

      {discountType === "order_discount" && (
        <>
          <InfoBox color="blue" title="How it works">Applies a discount to the entire order — skipping products in excluded collections or with excluded tags.</InfoBox>
          <Box title="Discount sub-type">
            <RadioRow checked={orderDiscountKind === "percentage"} onChange={() => setOrderDiscountKind("percentage")} label="Percentage off order total" description="e.g. 10% off the whole order (excl. combos, devices)" />
            <RadioRow checked={orderDiscountKind === "fixed_amount"} onChange={() => setOrderDiscountKind("fixed_amount")} label="Fixed amount off order total" description={`e.g. ${SYM}15 off the whole order (excl. certain products)`} />
          </Box>
          {orderDiscountKind === "percentage" ? (
            <div style={{ marginBottom: 16 }}><Label required>Discount percentage (%)</Label><Inp type="number" min="1" max="100" value={percentage} onChange={(e) => setPercentage(e.target.value)} placeholder="e.g. 10" style={{ maxWidth: 180 }} hasError={!!errors.percentage} />{errors.percentage && <FieldError>{errors.percentage}</FieldError>}<HelperText>Applied to all non-excluded items</HelperText></div>
          ) : (
            <div style={{ marginBottom: 16 }}><Label required>Amount off order {SYM}</Label><Inp type="number" min="0.01" step="0.01" value={amountOff} onChange={(e) => setAmountOff(e.target.value)} placeholder="e.g. 15.00" style={{ maxWidth: 220 }} hasError={!!errors.amountOff} />{errors.amountOff && <FieldError>{errors.amountOff}</FieldError>}<HelperText>Pro-rated across all non-excluded items</HelperText></div>
          )}
          <div style={{ marginBottom: 16 }}><Label>Minimum cart total to activate {SYM} (optional)</Label><Inp type="number" min="0" step="0.01" value={minSpend} onChange={(e) => setMinSpend(e.target.value)} placeholder="e.g. 50 (leave blank for no minimum)" style={{ maxWidth: 260 }} /><HelperText>Leave blank for no minimum spend requirement</HelperText></div>
          <Box title="Exclude collections">
            <div style={{ fontSize: 12, color: C.muted, marginBottom: 12, lineHeight: 1.5 }}>Products in these collections will <strong>not</strong> receive the discount.</div>
            <div style={{ display: "flex", flexDirection: "column", gap: 8, maxHeight: 220, overflowY: "auto" }}>
              {collections.map((c) => {
                const checked = excludedCollectionIds.includes(c.id);
                return (
                  <label key={c.id} style={{ display: "flex", alignItems: "center", gap: 10, cursor: "pointer", padding: "8px 10px", borderRadius: 6, background: checked ? C.navyLight : "transparent", border: `0.5px solid ${checked ? C.navy : C.border}` }}>
                    <input type="checkbox" checked={checked} onChange={() => toggleColl(c.id)} style={{ accentColor: C.navy, cursor: "pointer" }} />
                    <span style={{ fontSize: 13, color: checked ? C.navy : C.text, fontWeight: checked ? 600 : 400 }}>{c.title}</span>
                  </label>
                );
              })}
            </div>
            {excludedCollectionIds.length > 0 && <div style={{ marginTop: 10, fontSize: 12, color: C.muted }}>{excludedCollectionIds.length} collection{excludedCollectionIds.length !== 1 ? "s" : ""} excluded</div>}
          </Box>
          <Box title="Exclude by product tag">
            <div style={{ fontSize: 12, color: C.muted, marginBottom: 12 }}>Products with these tags will <strong>not</strong> receive the discount.</div>
            <TagInput tags={excludedTags} onAdd={(t) => setExcludedTags((p) => [...p, t])} onRemove={(t) => setExcludedTags((p) => p.filter((x) => x !== t))} placeholder="e.g. combo, device, bundle" />
          </Box>
        </>
      )}

      <BtnRow onBack={onBack} onNext={onNext} />
    </div>
  );
}

// ─── Step 5: Additional settings ───────────────────────────────────────────
function CombinesWithBox({ combinesWith, setCombinesWith }) {
  const toggle = (k) => setCombinesWith((prev) => ({ ...prev, [k]: !prev[k] }));
  const rows = [
    ["productDiscounts", "Other product discounts", "Allow multiple product discounts to stack on the same cart line."],
    ["orderDiscounts", "Order discounts", "Combine with discounts applied to the whole order."],
    ["shippingDiscounts", "Shipping discounts", "Combine with free or discounted shipping."],
  ];
  return (
    <Box title="Combines with">
      <div style={{ fontSize: 12, color: C.muted, marginBottom: 12, lineHeight: 1.5 }}>
        Choose which other discounts this one can stack with at checkout.
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        {rows.map(([key, label, desc]) => {
          const checked = !!combinesWith[key];
          return (
            <label key={key} style={{ display: "flex", alignItems: "flex-start", gap: 10, cursor: "pointer", padding: "10px 12px", borderRadius: 8, background: checked ? C.navyLight : "transparent", border: `0.5px solid ${checked ? C.navy : C.border}` }}>
              <input type="checkbox" checked={checked} onChange={() => toggle(key)} style={{ accentColor: C.navy, cursor: "pointer", marginTop: 2 }} />
              <div>
                <div style={{ fontSize: 13, fontWeight: 500, color: checked ? C.navy : C.text }}>{label}</div>
                <div style={{ fontSize: 12, color: C.muted, marginTop: 2, lineHeight: 1.4 }}>{desc}</div>
              </div>
            </label>
          );
        })}
      </div>
    </Box>
  );
}

function Step5({ startDate, setStartDate, endDate, setEndDate, combinesWith, setCombinesWith, onNext, onBack }) {
  return (
    <div style={{ background: C.surface, border: `0.5px solid ${C.border}`, borderRadius: 10, padding: "24px 28px" }}>
      <div style={{ fontSize: 16, fontWeight: 600, color: C.text, marginBottom: 4 }}>Additional settings</div>
      <Box title="Discount validity period">
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 16 }}>
          <div><Label htmlFor="startDate">Start date</Label><Inp id="startDate" type="date" value={startDate} onChange={(e) => setStartDate(e.target.value)} /><HelperText>Leave blank to start immediately</HelperText></div>
          <div><Label htmlFor="endDate">End date (optional)</Label><Inp id="endDate" type="date" value={endDate} onChange={(e) => setEndDate(e.target.value)} /><HelperText>Leave blank for no expiry</HelperText></div>
        </div>
      </Box>
      <CombinesWithBox combinesWith={combinesWith} setCombinesWith={setCombinesWith} />
      <BtnRow onBack={onBack} onNext={onNext} />
    </div>
  );
}

// ─── Step 6: Summary ───────────────────────────────────────────────────────
function Step6({
  discountType, method, code,
  eligibilityType, collectionId, manualProductIds, collections, products,
  customerEligibility, specificCustomerEmails, customerSegmentId, customerSegments,
  qty, totalPrice, fixedPrice, usageLimit, onePerCustomer,
  startDate, endDate, percentage, amountOff, buyQty, getQty, getDiscount,
  minSpend, maxSpend, giftQty, giftDiscount, giftFixedAmount, giftProductTitle,
  repeating, orderDiscountKind, excludedCollectionIds, excludedTags,
  onBack, onSave, isLoading, actionData,
}) {
  const collectionName = collections.find((c) => c.id === collectionId)?.title ?? "All products";
  const eligibilityLabel = eligibilityType === "manual_products"
    ? `${manualProductIds.length} product(s) selected`
    : collectionName;
  const excludedNames = excludedCollectionIds.map((id) => collections.find((c) => c.id === id)?.title ?? id).join(", ");
  const customerLabel = customerEligibility === "specific_customers"
    ? `${specificCustomerEmails.length} specific customer(s)`
    : customerEligibility === "customer_segment"
    ? (customerSegments.find((s) => s.id === customerSegmentId)?.name ?? "Selected segment")
    : "All customers";
  const giftDiscountLabel = giftFixedAmount ? `${SYM}${giftFixedAmount} off gift` : `${giftDiscount}% off gift`;

  const getRuleDescription = () => {
    switch (discountType) {
      case "fixed_price": return `${SYM}${parseFloat(fixedPrice || 0).toFixed(2)} per item`;
      case "buy_x_for_y": return `Buy ${qty} items → pay ${SYM}${parseFloat(totalPrice || 0).toFixed(2)} total`;
      case "percentage": return `${percentage}% off each item`;
      case "fixed_amount_off": return `${SYM}${parseFloat(amountOff || 0).toFixed(2)} off each item`;
      case "buy_x_get_y": return `Buy ${buyQty} get ${getQty} at ${getDiscount}% off`;
      case "bogo": return `Buy ${buyQty} get 1 at ${getDiscount}% off`;
      case "tiered_percentage": return `Volume-based percentage discount`;
      case "spend_x_get_discount": return `Spend ${SYM}${minSpend}+ → ${percentage}% off`;
      case "free_shipping": return `Free shipping over ${SYM}${minSpend}`;
      case "tiered_buy_x_for_y": return `Tiered bundle pricing`;
      case "gift_with_purchase": return `Spend ${SYM}${minSpend}${maxSpend ? `–${SYM}${maxSpend}` : "+"} → ${giftQty} gift(s) ${giftDiscountLabel}${repeating ? " (repeating)" : ""}`;
      case "order_discount": return orderDiscountKind === "fixed_amount" ? `${SYM}${parseFloat(amountOff || 0).toFixed(2)} off order` : `${percentage}% off order`;
      default: return "Custom discount";
    }
  };

  const rows = [
    ["Discount type", discountType.replace(/_/g, " ").replace(/\b\w/g, (l) => l.toUpperCase())],
    ["Method", method === "automatic" ? "Automatic" : `Code: ${code}`],
    ...(discountType === "order_discount"
      ? [["Applies to", "All products in cart"], ["Excluded coll", excludedNames || "None"], ["Excluded tags", excludedTags.length ? excludedTags.join(", ") : "None"], ["Min. spend", minSpend ? `${SYM}${minSpend}` : "No minimum"]]
      : [["Eligible products", eligibilityLabel]]),
    ["Customer eligibility", customerLabel],
    ...(discountType === "gift_with_purchase" && giftProductTitle ? [["Gift product", giftProductTitle]] : []),
    ["Rule", getRuleDescription()],
    ["Usage limit", usageLimit || "Unlimited"],
    ["One per customer", onePerCustomer === "yes" ? "Yes" : "No"],
    ["Start date", startDate || "Immediately"],
    ["End date", endDate || "No expiry"],
  ];

  return (
    <div style={{ background: C.surface, border: `0.5px solid ${C.border}`, borderRadius: 10, padding: "24px 28px" }}>
      <div style={{ fontSize: 16, fontWeight: 600, color: C.text, marginBottom: 4 }}>Discount summary</div>
      <div style={{ fontSize: 13, color: C.muted, marginBottom: 20 }}>Review your discount before saving</div>
      {actionData?.errors?.length > 0 && <Alert type="error">{actionData.errors.map((e, i) => <div key={i}>{e.field}: {e.message}</div>)}</Alert>}
      <div style={{ border: `0.5px solid ${C.border}`, borderRadius: 8, overflow: "hidden", marginBottom: 20 }}>
        <div style={{ background: C.navy, padding: "14px 18px" }}>
          <div style={{ fontSize: 14, fontWeight: 600, color: "#fff" }}>{getRuleDescription()}</div>
          <div style={{ fontSize: 12, color: "#93c5fd", marginTop: 2 }}>{method === "automatic" ? "Automatic discount" : `Discount code: ${code}`}</div>
        </div>
        {rows.map(([label, value], i) => (
          <div key={label} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "11px 18px", borderBottom: i < rows.length - 1 ? `0.5px solid #f3f4f6` : "none", background: i % 2 === 0 ? C.surface : C.bg, fontSize: 13 }}>
            <span style={{ color: C.muted }}>{label}</span>
            <span style={{ fontWeight: 500, color: label === "Rule" ? C.green : C.text }}>{value}</span>
          </div>
        ))}
      </div>
      <InfoBox color="green"><strong>Ready to save!</strong> This discount will be applied automatically at checkout.</InfoBox>
      <BtnRow onBack={onBack} onSave={onSave} isLoading={isLoading} />
    </div>
  );
}

// ─── Success ───────────────────────────────────────────────────────────────
function SuccessScreen() {
  return (
    <div style={{ display: "flex", alignItems: "center", justifyContent: "center", minHeight: "100vh", background: C.bg, fontFamily: "-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif" }}>
      <div style={{ background: C.surface, border: `0.5px solid ${C.border}`, borderRadius: 12, padding: "40px 48px", textAlign: "center", maxWidth: 440, width: "100%" }}>
        <div style={{ width: 64, height: 64, borderRadius: "50%", background: C.successBg, display: "flex", alignItems: "center", justifyContent: "center", margin: "0 auto 20px" }}>
          <svg width="28" height="28" viewBox="0 0 28 28" fill="none"><path d="M6 14L11 19L22 9" stroke={C.green} strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" /></svg>
        </div>
        <div style={{ fontSize: 20, fontWeight: 600, color: C.text, marginBottom: 8 }}>Discount created!</div>
        <div style={{ fontSize: 14, color: C.muted, marginBottom: 28 }}>Your discount is now active at checkout.</div>
        <div style={{ display: "flex", gap: 12, justifyContent: "center" }}>
          <button onClick={() => window.location.reload()} style={{ padding: "10px 20px", background: C.navy, color: "#fff", border: "none", borderRadius: 6, fontSize: 14, fontWeight: 500, cursor: "pointer" }}>+ Create another</button>
          <a href="/app" style={{ padding: "10px 20px", background: C.surface, color: C.text, border: `0.5px solid ${C.border}`, borderRadius: 6, fontSize: 14, textDecoration: "none", display: "inline-block" }}>Dashboard</a>
        </div>
      </div>
    </div>
  );
}

// ─── Validation ────────────────────────────────────────────────────────────
function validate(step, state, customerSegments = []) {
  const errors = {};
  if (step === 1) {
    if (state.method === "code" && !state.code?.trim()) errors.code = "Discount code is required.";
  }
  if (step === 2) {
    if (state.discountType !== "order_discount") {
      if (state.eligibilityType === "collection" && !state.collectionId) errors.collectionId = "Please select a collection.";
      if (state.eligibilityType === "manual_products" && state.manualProductIds.length === 0) errors.manualProductIds = "Please select at least one product.";
    }
  }
  if (step === 3) {
    if (state.customerEligibility === "specific_customers" && state.specificCustomerEmails.length === 0) errors.specificCustomerEmails = "Please add at least one customer email.";
    if (state.customerEligibility === "customer_segment" && customerSegments.length > 0 && !state.customerSegmentId) errors.customerSegmentId = "Please select a customer segment.";
  }
  if (step === 4) {
    const dt = state.discountType;
    if (dt === "fixed_price" && !state.fixedPrice) errors.fixedPrice = "Fixed price is required.";
    if (dt === "buy_x_for_y") {
      if (!state.qty || parseInt(state.qty) < 1) errors.qty = "Bundle quantity is required.";
      if (!state.totalPrice || parseFloat(state.totalPrice) <= 0) errors.totalPrice = "Bundle price is required.";
    }
    if (dt === "percentage" && (!state.percentage || parseFloat(state.percentage) <= 0)) errors.percentage = "Percentage is required (1–100).";
    if (dt === "fixed_amount_off" && (!state.amountOff || parseFloat(state.amountOff) <= 0)) errors.amountOff = "Amount off is required.";
    if ((dt === "buy_x_get_y" || dt === "bogo") && (!state.buyQty || parseInt(state.buyQty) < 1)) errors.buyQty = "Buy quantity is required.";
    if (dt === "buy_x_get_y" && (!state.getQty || parseInt(state.getQty) < 1)) errors.getQty = "Get quantity is required.";
    if (dt === "spend_x_get_discount") {
      if (!state.minSpend || parseFloat(state.minSpend) <= 0) errors.minSpend = "Minimum spend is required.";
      if (!state.percentage || parseFloat(state.percentage) <= 0) errors.percentage = "Percentage is required.";
    }
    if (dt === "free_shipping" && (!state.minSpend || parseFloat(state.minSpend) <= 0)) errors.minSpend = "Minimum order total is required.";
    if (dt === "gift_with_purchase" && (!state.minSpend || parseFloat(state.minSpend) <= 0)) errors.minSpend = "Minimum spend is required.";
    if (dt === "order_discount") {
      if (state.orderDiscountKind === "percentage" && (!state.percentage || parseFloat(state.percentage) <= 0)) errors.percentage = "Percentage is required.";
      if (state.orderDiscountKind === "fixed_amount" && (!state.amountOff || parseFloat(state.amountOff) <= 0)) errors.amountOff = "Amount off is required.";
    }
  }
  return errors;
}

// ─── Main ──────────────────────────────────────────────────────────────────
export default function NewDiscount() {
  const { functionId, collections, products, customerSegments, currencyCode } = useLoaderData();
  setCur(currencyCode);
  const actionData = useActionData();
  const submit = useSubmit();
  const navigation = useNavigation();
  const [searchParams] = useSearchParams();

  const typeFromUrl = (searchParams.get("type") ?? "buy_x_for_y").replace(/-/g, "_");
  const skipType = searchParams.get("skip") === "1";

  const [step, setStep] = useState(skipType ? 1 : 0);
  const [stepErrors, setStepErrors] = useState({});
  const [discountType, setDiscountType] = useState(typeFromUrl || "buy_x_for_y");

  // Step 1 – Method
  const [title, setTitle] = useState("");
  const [method, setMethod] = useState("automatic");
  const [code, setCode] = useState(genCode());
  const [usageLimit, setUsageLimit] = useState("");
  const [onePerCustomer, setOnePerCustomer] = useState("no");

  // Step 2 – Product eligibility
  const [eligibilityType, setEligibilityType] = useState("collection");
  const [collectionId, setCollectionId] = useState(collections[0]?.id ?? "");
  const [manualProductIds, setManualProductIds] = useState([]);

  // Step 3 – Customer eligibility
  const [customerEligibility, setCustomerEligibility] = useState("all");
  const [specificCustomerEmails, setSpecificCustomerEmails] = useState([]);
  const [customerSegmentId, setCustomerSegmentId] = useState("");

  // Step 4 – Discount values
  const [qty, setQty] = useState("");
  const [totalPrice, setTotalPrice] = useState("");
  const [fixedPrice, setFixedPrice] = useState("");
  const [percentage, setPercentage] = useState("");
  const [amountOff, setAmountOff] = useState("");
  const [buyQty, setBuyQty] = useState("1");
  const [getQty, setGetQty] = useState("1");
  const [getDiscount, setGetDiscount] = useState("100");
  const [minSpend, setMinSpend] = useState("");
  const [tiers, setTiers] = useState([{ minQty: "", percentage: "", minProducts: "", fixedPrice: "" }]);
  const [maxSpend, setMaxSpend] = useState("");
  const [giftQty, setGiftQty] = useState("1");
  const [giftDiscount, setGiftDiscount] = useState("100");
  const [giftFixedAmount, setGiftFixedAmount] = useState("");
  const [giftProductId, setGiftProductId] = useState("");
  const [giftVariantId, setGiftVariantId] = useState("");
  const [giftProductTitle, setGiftProductTitle] = useState("");
  const [repeating, setRepeating] = useState(false);
  const [orderDiscountKind, setOrderDiscountKind] = useState("percentage");
  const [excludedCollectionIds, setExcludedCollectionIds] = useState([]);
  const [excludedTags, setExcludedTags] = useState([]);

  // Step 5 – Dates
  const [startDate, setStartDate] = useState("");
  const [endDate, setEndDate] = useState("");
  const [combinesWith, setCombinesWith] = useState({ productDiscounts: true, orderDiscounts: false, shippingDiscounts: false });

  const navigate = useNavigate();
  useEffect(() => {
    if (actionData?.success) navigate("/app/discounts");
  }, [actionData, navigate]);

  const isLoading = navigation.state === "submitting";

  const state = { method, code, discountType, eligibilityType, collectionId, manualProductIds, customerEligibility, specificCustomerEmails, customerSegmentId, fixedPrice, qty, totalPrice, percentage, amountOff, buyQty, getQty, minSpend, orderDiscountKind };

  const next = () => {
    const errors = validate(step, state, customerSegments);
    if (Object.keys(errors).length > 0) { setStepErrors(errors); return; }
    setStepErrors({});
    setStep((s) => Math.min(s + 1, 6));
  };
  const prev = () => { setStepErrors({}); setStep((s) => Math.max(s - 1, 0)); };

  const handleSave = () => {
    submit(
      {
        config: JSON.stringify({
          functionId, discountType, method, code,
          usageLimit, onePerCustomer,
          title: title.trim() || null,
          // Product eligibility
          eligibilityType, collectionId, manualProductIds,
          // Customer eligibility
          customerEligibility, specificCustomerEmails, customerSegmentId,
          // Values
          startDate, endDate,
          fixedPrice, qty, totalPrice,
          percentage, amountOff,
          buyQty: parseInt(buyQty || 1), getQty: parseInt(getQty || 1),
          getDiscount: parseFloat(getDiscount || 100),
          minSpend: parseFloat(minSpend || 0),
          buyXForY: { quantity: parseInt(qty || 0), price: parseFloat(totalPrice || 0) },
          tiers,
          maxSpend: maxSpend ? parseFloat(maxSpend) : null,
          giftQty: parseInt(giftQty || 1),
          giftDiscount: parseFloat(giftDiscount || 100),
          giftFixedAmount: giftFixedAmount !== "" ? parseFloat(giftFixedAmount) : null,
          giftProductId: giftProductId || null,
          giftVariantId: giftVariantId || null,
          giftProductTitle: giftProductTitle || null,
          repeating,
          orderDiscountKind,
          excludedCollectionIds,
          excludedTags,
          combinesWith,
        }),
      },
      { method: "post" }
    );
  };

  return (
    <>
      <style>{`@keyframes spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } } * { box-sizing: border-box; }`}</style>
      <div style={{ display: "flex", minHeight: "calc(100vh - 80px)", background: C.bg, fontFamily: "-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif" }}>
        <Sidebar step={step} setStep={setStep} />
        <div style={{ flex: 1, padding: "32px 40px", maxWidth: 780, overflowY: "auto" }}>
          <div style={{ marginBottom: 24 }}>
            <h1 style={{ fontSize: 20, fontWeight: 600, color: C.text, margin: "0 0 4px" }}>Create discount</h1>
            <p style={{ fontSize: 13, color: C.muted, margin: 0 }}>{STEPS[step].sub}</p>
          </div>

          {step === 0 && <Step0 discountType={discountType} setDiscountType={setDiscountType} onNext={next} />}

          {step === 1 && (
            <Step1
              method={method} setMethod={setMethod}
              code={code} setCode={setCode}
              usageLimit={usageLimit} setUsageLimit={setUsageLimit}
              onePerCustomer={onePerCustomer} setOnePerCustomer={setOnePerCustomer}
              title={title} setTitle={setTitle}
              onNext={next} onBack={prev} errors={stepErrors}
            />
          )}

          {step === 2 && (
            <Step2
              discountType={discountType}
              collections={collections} products={products}
              collectionId={collectionId} setCollectionId={setCollectionId}
              eligibilityType={eligibilityType} setEligibilityType={setEligibilityType}
              manualProductIds={manualProductIds} setManualProductIds={setManualProductIds}
              onNext={next} onBack={prev} errors={stepErrors}
            />
          )}

          {step === 3 && (
            <Step3
              customerEligibility={customerEligibility} setCustomerEligibility={setCustomerEligibility}
              specificCustomerEmails={specificCustomerEmails} setSpecificCustomerEmails={setSpecificCustomerEmails}
              customerSegmentId={customerSegmentId} setCustomerSegmentId={setCustomerSegmentId}
              customerSegments={customerSegments}
              onNext={next} onBack={prev} errors={stepErrors}
            />
          )}

          {step === 4 && (
            <Step4
              discountType={discountType}
              qty={qty} setQty={setQty} totalPrice={totalPrice} setTotalPrice={setTotalPrice}
              fixedPrice={fixedPrice} setFixedPrice={setFixedPrice}
              percentage={percentage} setPercentage={setPercentage}
              amountOff={amountOff} setAmountOff={setAmountOff}
              buyQty={buyQty} setBuyQty={setBuyQty} getQty={getQty} setGetQty={setGetQty}
              getDiscount={getDiscount} setGetDiscount={setGetDiscount}
              minSpend={minSpend} setMinSpend={setMinSpend}
              tiers={tiers} setTiers={setTiers}
              maxSpend={maxSpend} setMaxSpend={setMaxSpend}
              giftQty={giftQty} setGiftQty={setGiftQty}
              giftDiscount={giftDiscount} setGiftDiscount={setGiftDiscount}
              giftFixedAmount={giftFixedAmount} setGiftFixedAmount={setGiftFixedAmount}
              giftProductId={giftProductId} giftVariantId={giftVariantId} giftProductTitle={giftProductTitle}
              onSelectGiftProduct={({ giftProductId: pid, giftVariantId: vid, giftProductTitle: t }) => {
                setGiftProductId(pid || ""); setGiftVariantId(vid || ""); setGiftProductTitle(t || "");
              }}
              onClearGiftProduct={() => { setGiftProductId(""); setGiftVariantId(""); setGiftProductTitle(""); }}
              repeating={repeating} setRepeating={setRepeating}
              orderDiscountKind={orderDiscountKind} setOrderDiscountKind={setOrderDiscountKind}
              excludedCollectionIds={excludedCollectionIds} setExcludedCollectionIds={setExcludedCollectionIds}
              excludedTags={excludedTags} setExcludedTags={setExcludedTags}
              collections={collections}
              onNext={next} onBack={prev} errors={stepErrors}
            />
          )}

          {step === 5 && (
            <Step5
              startDate={startDate} setStartDate={setStartDate}
              endDate={endDate} setEndDate={setEndDate}
              combinesWith={combinesWith} setCombinesWith={setCombinesWith}
              onNext={next} onBack={prev}
            />
          )}

          {step === 6 && (
            <Step6
              discountType={discountType} method={method} code={code}
              eligibilityType={eligibilityType} collectionId={collectionId}
              manualProductIds={manualProductIds} collections={collections} products={products}
              customerEligibility={customerEligibility} specificCustomerEmails={specificCustomerEmails}
              customerSegmentId={customerSegmentId} customerSegments={customerSegments}
              qty={qty} totalPrice={totalPrice} fixedPrice={fixedPrice}
              percentage={percentage} amountOff={amountOff}
              buyQty={buyQty} getQty={getQty} getDiscount={getDiscount}
              minSpend={minSpend} maxSpend={maxSpend}
              giftQty={giftQty} giftDiscount={giftDiscount}
              giftFixedAmount={giftFixedAmount} giftProductTitle={giftProductTitle}
              repeating={repeating}
              orderDiscountKind={orderDiscountKind}
              excludedCollectionIds={excludedCollectionIds} excludedTags={excludedTags}
              usageLimit={usageLimit} onePerCustomer={onePerCustomer}
              startDate={startDate} endDate={endDate}
              onBack={prev} onSave={handleSave}
              isLoading={isLoading} actionData={actionData}
            />
          )}
        </div>
      </div>
    </>
  );
}