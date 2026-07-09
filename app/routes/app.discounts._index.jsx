import { useState, useEffect, useRef } from "react";
import { useLoaderData, useSubmit, useNavigation, useActionData } from "react-router";
import { authenticate } from "../shopify.server";
import { Link } from "react-router";
import { logDiscountAction } from "../utils/discountLogger.server";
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

// ── Helper: resolve collection IDs → product GIDs ─────────────────────────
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

// ─── Loader ────────────────────────────────────────────────────────────────
export const loader = async ({ request }) => {
  const { admin } = await authenticate.admin(request);

  const shopRes = await admin.graphql(`query { shop { currencyCode } }`);
  const currencyCode = (await shopRes.json()).data?.shop?.currencyCode ?? "GBP";

  const [discountRes, collectionRes, functionRes, productRes] = await Promise.all([
    admin.graphql(`
      query GetAppDiscounts {
        discountNodes(first: 50) {
          edges {
            node {
              id
              metafield(namespace: "fixed-price-discount", key: "config") { value }
              discount {
                __typename
                ... on DiscountAutomaticApp {
                  title status startsAt endsAt
                  appDiscountType { functionId }
                }
              }
            }
          }
        }
      }
    `),
    admin.graphql(`query { collections(first:50) { edges { node { id title } } } }`),
    admin.graphql(`query { shopifyFunctions(first:25) { nodes { id title } } }`),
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
    // App doesn't have read_customers scope — customer segments unavailable
    customerSegments = [];
  }

  const discountData = await discountRes.json();
  const collectionData = await collectionRes.json();
  const functionData = await functionRes.json();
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

  const discounts = discountData.data.discountNodes.edges
    .filter((e) => {
      if (!discountFunction?.id) return true;
      return e.node.discount?.appDiscountType?.functionId === discountFunction?.id;
    })
    .map((e) => ({
      id: e.node.id,
      numericId: e.node.id.split("/").pop(),
      title: e.node.discount.title,
      status: e.node.discount.status,
      startsAt: e.node.discount.startsAt,
      endsAt: e.node.discount.endsAt,
      config: e.node.metafield?.value ? JSON.parse(e.node.metafield.value) : {},
    }));

  return { discounts, collections, products, customerSegments, currencyCode, functionId: discountFunction?.id ?? null };
};

// ─── Shared helpers ────────────────────────────────────────────────────────
function getTypeLabel(discountType) {
  const map = {
    fixed_price: "Fixed price per item",
    buy_x_for_y: "Buy X for Y",
    percentage: "Percentage off",
    fixed_amount_off: "Fixed amount off",
    buy_x_get_y: "Buy X get Y free",
    bogo: "BOGO",
    tiered_percentage: "Volume / Tiered discount",
    spend_x_get_discount: "Spend X get % off",
    free_shipping: "Free shipping",
    tiered_buy_x_for_y: "Tiered Buy X for Y",
    gift_with_purchase: "Gift with Purchase",
    order_discount: "Order Discount",
  };
  return map[discountType] ?? discountType ?? "Discount";
}

function getConfigSummary(cfg, collections = []) {
  switch (cfg.discountType) {
    case "fixed_price": return `Fixed ${SYM}${parseFloat(cfg.fixedPrice || 0).toFixed(2)} per item`;
    case "buy_x_for_y": return `Buy ${cfg.buyXForY?.quantity ?? "?"} for ${SYM}${parseFloat(cfg.buyXForY?.price || 0).toFixed(2)}`;
    case "percentage": return `${cfg.percentage}% off eligible items`;
    case "fixed_amount_off": return `${SYM}${parseFloat(cfg.amountOff || 0).toFixed(2)} off each item`;
    case "buy_x_get_y": return `Buy ${cfg.buyQty} get ${cfg.getQty} at ${cfg.getDiscount ?? 100}% off`;
    case "bogo": return `Buy ${cfg.buyQty} get 1 at ${cfg.getDiscount ?? 100}% off`;
    case "tiered_percentage": return `Volume discount (${(cfg.tiers || []).length} tier${(cfg.tiers || []).length !== 1 ? "s" : ""})`;
    case "spend_x_get_discount": return `Spend ${SYM}${cfg.minSpend}+ → ${cfg.percentage}% off`;
    case "free_shipping": return `Free shipping over ${SYM}${cfg.minSpend}`;
    case "tiered_buy_x_for_y": return `Tiered bundles (${(cfg.tiers || []).length} tier${(cfg.tiers || []).length !== 1 ? "s" : ""})`;
    case "gift_with_purchase": return `Free gift when you spend ${SYM}${cfg.minSpend}`;
    case "order_discount":
      return cfg.orderDiscountKind === "fixed_amount"
        ? `${SYM}${parseFloat(cfg.amountOff || 0).toFixed(2)} off order`
        : `${cfg.percentage}% off order`;
    default: return "Discount";
  }
}

function getDetailRows(cfg, collections) {
  const collectionName = collections.find((c) => c.id === cfg.collectionId)?.title ?? "—";
  const eligibilityLabel =
    cfg.eligibilityType === "manual_products" ? `${(cfg.manualProductIds || []).length} product(s) selected`
    : cfg.eligibilityType === "collection" ? collectionName
    : "All products";

  const customerLabel =
    cfg.customerEligibility === "specific_customers" ? "Specific customers"
    : cfg.customerEligibility === "customer_segment" ? "Customer segment"
    : "All customers";

  const common = [
    ["Eligible products", eligibilityLabel],
    ["Customer eligibility", customerLabel],
    ["Usage limit", cfg.usageLimit ?? "Unlimited"],
    ["One per customer", cfg.onePerCustomer ? "Yes" : "No"],
  ];

  switch (cfg.discountType) {
    case "fixed_price":
      return [["Fixed price", `${SYM}${parseFloat(cfg.fixedPrice || 0).toFixed(2)} per item`], ...common];
    case "buy_x_for_y":
      return [["Bundle rule", `Buy ${cfg.buyXForY?.quantity ?? "?"}+ → pay ${SYM}${parseFloat(cfg.buyXForY?.price || 0).toFixed(2)}`], ...common];
    case "percentage":
      return [["Discount", `${cfg.percentage}% off`], ...common];
    case "fixed_amount_off":
      return [["Amount off", `${SYM}${parseFloat(cfg.amountOff || 0).toFixed(2)} per item`], ...common];
    case "buy_x_get_y":
      return [["Rule", `Buy ${cfg.buyQty} → get ${cfg.getQty} at ${cfg.getDiscount ?? 100}% off`], ...common];
    case "bogo":
      return [["Rule", `Buy ${cfg.buyQty} → get 1 at ${cfg.getDiscount ?? 100}% off`], ...common];
    case "tiered_percentage": {
      const tDesc = (cfg.tiers || []).map((t) => `${t.minQty}+ items → ${t.percentage}% off`).join(" | ");
      return [["Tiers", tDesc || "—"], ...common];
    }
    case "spend_x_get_discount":
      return [["Rule", `Spend ${SYM}${cfg.minSpend}+ → ${cfg.percentage}% off`], ...common];
    case "free_shipping":
      return [["Min. order", `${SYM}${cfg.minSpend}`], ["Discount", "100% off shipping"], ...common];
    case "tiered_buy_x_for_y": {
      const tDesc = (cfg.tiers || []).map((t) => `Buy ${t.minProducts} for ${SYM}${parseFloat(t.fixedPrice || 0).toFixed(2)}`).join(" | ");
      return [["Tiers", tDesc || "—"], ...common];
    }
    case "gift_with_purchase":
      return [["Min. spend", `${SYM}${cfg.minSpend}`], ["Free gifts", `${cfg.giftQty ?? 1} item(s) at ${cfg.giftDiscount ?? 100}% off`], ["Repeating", cfg.repeating ? "Yes" : "No"], ...common];
    case "order_discount": {
      const excCollNames = (cfg.excludedCollectionIds || [])
        .map((id) => collections.find((c) => c.id === id)?.title ?? id)
        .join(", ");
      const excTags = (cfg.excludedTags || []).join(", ");
      return [
        ["Discount", cfg.orderDiscountKind === "fixed_amount" ? `${SYM}${parseFloat(cfg.amountOff || 0).toFixed(2)} off order` : `${cfg.percentage}% off order`],
        ["Min. spend", cfg.minSpend ? `${SYM}${cfg.minSpend}` : "No minimum"],
        ["Excluded collections", excCollNames || "None"],
        ["Excluded tags", excTags || "None"],
        ["Customer eligibility", customerLabel],
        ["Usage limit", cfg.usageLimit ?? "Unlimited"],
        ["One per customer", cfg.onePerCustomer ? "Yes" : "No"],
      ];
    }
    default: return common;
  }
}

// ─── Action ────────────────────────────────────────────────────────────────
export const action = async ({ request }) => {
  const { admin, session } = await authenticate.admin(request);
  const shop = session.shop;
  const formData = await request.formData();
  const intent = formData.get("intent");

  const shopRes = await admin.graphql(`query { shop { currencyCode } }`);
  const currencyCode = (await shopRes.json()).data?.shop?.currencyCode ?? "GBP";
  setCur(currencyCode);

  // ── DEACTIVATE ──────────────────────────────────────────────────────────
  if (intent === "deactivate") {
    const discountId = formData.get("discountId");
    const discountName = formData.get("discountName");
    const numericId = discountId.split("/").pop();

    // read current config so we don't lose settings
    const curRes = await admin.graphql(
      `query GetCfg($id: ID!) {
        discountNode(id: $id) { metafield(namespace: "fixed-price-discount", key: "config") { value } }
      }`,
      { variables: { id: discountId } }
    );
    const curCfg = JSON.parse((await curRes.json()).data?.discountNode?.metafield?.value ?? "{}");
    curCfg.active = false;

    const res = await admin.graphql(
      `mutation DeactivateDiscount($id: ID!, $discount: DiscountAutomaticAppInput!) {
        discountAutomaticAppUpdate(id: $id, automaticAppDiscount: $discount) {
          automaticAppDiscount { discountId status }
          userErrors { field message }
        }
      }`,
      {
        variables: {
          id: discountId,
          discount: {
            endsAt: new Date().toISOString(),
            metafields: [{
              namespace: "fixed-price-discount",
              key: "config",
              type: "json",
              value: JSON.stringify(curCfg),
            }],
          },
        },
      }
    );
    const data = await res.json();
    const errors = data.data?.discountAutomaticAppUpdate?.userErrors;
    if (errors?.length > 0) return { errors, intent: "deactivate" };
    await logDiscountAction(shop, numericId, discountName || "Unknown", "deactivated");
    return { success: true, intent: "deactivate" };
  }

  // ── ACTIVATE ────────────────────────────────────────────────────────────
  if (intent === "activate") {
    const discountId = formData.get("discountId");
    const discountName = formData.get("discountName");
    const numericId = discountId.split("/").pop();

    const actCurRes = await admin.graphql(
      `query GetCfg($id: ID!) {
        discountNode(id: $id) { metafield(namespace: "fixed-price-discount", key: "config") { value } }
      }`,
      { variables: { id: discountId } }
    );
    const actCfg = JSON.parse((await actCurRes.json()).data?.discountNode?.metafield?.value ?? "{}");
    actCfg.active = true;

    const res = await admin.graphql(
      `mutation ActivateDiscount($id: ID!, $discount: DiscountAutomaticAppInput!) {
        discountAutomaticAppUpdate(id: $id, automaticAppDiscount: $discount) {
          automaticAppDiscount { discountId status }
          userErrors { field message }
        }
      }`,
      {
        variables: {
          id: discountId,
          discount: {
            endsAt: null,
            startsAt: new Date().toISOString(),
            metafields: [{
              namespace: "fixed-price-discount",
              key: "config",
              type: "json",
              value: JSON.stringify(actCfg),
            }],
          },
        },
      }
    );
    const data = await res.json();
    const errors = data.data?.discountAutomaticAppUpdate?.userErrors;
    if (errors?.length > 0) return { errors, intent: "activate" };
    await logDiscountAction(shop, numericId, discountName || "Unknown", "activated");
    return { success: true, intent: "activate" };
  }

  // ── DELETE ──────────────────────────────────────────────────────────────
  if (intent === "delete") {
    const discountId = formData.get("discountId");
    const discountName = formData.get("discountName");
    const numericId = discountId.split("/").pop();
    const res = await admin.graphql(
      `mutation DeleteDiscount($id: ID!) { discountAutomaticDelete(id: $id) { deletedAutomaticDiscountId userErrors { field message } } }`,
      { variables: { id: discountId } }
    );
    const data = await res.json();
    const errors = data.data?.discountAutomaticDelete?.userErrors;
    if (errors?.length > 0) return { errors, intent: "delete" };
    await logDiscountAction(shop, numericId, discountName || "Unknown", "deleted");
    return { success: true, intent: "delete" };
  }

  // ── UPDATE ──────────────────────────────────────────────────────────────
  if (intent === "update") {
    const discountId = formData.get("discountId");
    const config = JSON.parse(formData.get("config"));
    const numericId = discountId.split("/").pop();

    const excludedProductIds = await resolveExcludedProductIds(
      admin,
      config.excludedCollectionIds || []
    );

    const newTitle = (config.title && config.title.trim())
      ? config.title.trim()
      : (() => {
        switch (config.discountType) {
          case "fixed_price": return `Fixed Price ${SYM}${config.fixedPrice}`;
          case "buy_x_for_y": return `Buy ${config.qty} for ${SYM}${config.totalPrice}`;
          case "percentage": return `${config.percentage}% off`;
          case "fixed_amount_off": return `${SYM}${config.amountOff} off per item`;
          case "buy_x_get_y": return `Buy ${config.buyQty} get ${config.getQty} free`;
          case "bogo": return `BOGO – Buy ${config.buyQty} get 1 at ${config.getDiscount}% off`;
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
      })();

    const res = await admin.graphql(
      `mutation UpdateDiscount($id: ID!, $discount: DiscountAutomaticAppInput!) {
      discountAutomaticAppUpdate(id: $id, automaticAppDiscount: $discount) {
        automaticAppDiscount { discountId }
        userErrors { field message }
      }
    }`,
      {
        variables: {
          id: discountId,
          discount: {
            title: newTitle,
            startsAt: config.startDate
              ? new Date(config.startDate).toISOString()
              : new Date().toISOString(),
            endsAt: config.endDate
              ? new Date(config.endDate).toISOString()
              : null,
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
                active: config.active !== false,
                currencyCode,
                currencySymbol: SYM,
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
                giftQty: parseInt(config.giftQty || 1),
                giftDiscount: parseFloat(config.giftDiscount || 100),
                repeating: config.repeating === true || config.repeating === "true",
                orderDiscountKind: config.orderDiscountKind || "percentage",
                excludedCollectionIds: config.excludedCollectionIds || [],
                excludedTags: config.excludedTags || [],
                excludedProductIds,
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
              }),
            }],
          },
        },
      }
    );
    const data = await res.json();
    const errors = data.data?.discountAutomaticAppUpdate?.userErrors;
    if (errors?.length > 0) return { errors, intent: "update" };

    await logDiscountAction(shop, numericId, newTitle, "updated");
    return { success: true, intent: "update" };
  }

  // ── BULK: activate / deactivate / delete ──────────────────────────────────
  if (intent === "bulk-activate" || intent === "bulk-deactivate" || intent === "bulk-delete") {
    const ids = JSON.parse(formData.get("discountIds") || "[]");
    const kind = intent.replace("bulk-", "");
    let count = 0;
    const errors = [];
    for (const id of ids) {
      try {
        if (kind === "delete") {
          const r = await admin.graphql(
            `mutation Del($id: ID!) { discountAutomaticDelete(id: $id) { deletedAutomaticDiscountId userErrors { field message } } }`,
            { variables: { id } }
          );
          const e = (await r.json()).data?.discountAutomaticDelete?.userErrors;
          if (e?.length) errors.push(...e); else count++;
        } else {
          const cur = await admin.graphql(
            `query GetCfg($id: ID!) { discountNode(id: $id) { metafield(namespace: "fixed-price-discount", key: "config") { value } } }`,
            { variables: { id } }
          );
          const cfg = JSON.parse((await cur.json()).data?.discountNode?.metafield?.value ?? "{}");
          cfg.active = kind === "activate";
          const discount = kind === "activate"
            ? { startsAt: new Date().toISOString(), endsAt: null, metafields: [{ namespace: "fixed-price-discount", key: "config", type: "json", value: JSON.stringify(cfg) }] }
            : { endsAt: new Date().toISOString(), metafields: [{ namespace: "fixed-price-discount", key: "config", type: "json", value: JSON.stringify(cfg) }] };
          const r = await admin.graphql(
            `mutation Upd($id: ID!, $discount: DiscountAutomaticAppInput!) {
              discountAutomaticAppUpdate(id: $id, automaticAppDiscount: $discount) { userErrors { field message } }
            }`,
            { variables: { id, discount } }
          );
          const e = (await r.json()).data?.discountAutomaticAppUpdate?.userErrors;
          if (e?.length) errors.push(...e); else count++;
        }
      } catch (err) {
        errors.push({ message: String(err?.message || err) });
      }
    }
    const word = kind === "activate" ? "activated" : kind === "deactivate" ? "deactivated" : "deleted";
    await logDiscountAction(shop, "bulk", `${count} discount(s)`, word);
    return { success: true, intent, kind, ids, count, errors: errors.length ? errors : undefined };
  }

  return { success: false };
};

// ─── Design tokens ─────────────────────────────────────────────────────────
const C = {
  navy: "#1a3a5c",
  navyLight: "#f0f4f8",
  navyMid: "#e8eef4",
  green: "#008060",
  greenBorder: "#6ee7b7",
  greenText: "#065f46",
  border: "#e1e3e5",
  bg: "#f6f6f7",
  surface: "#ffffff",
  text: "#1a1a1a",
  muted: "#6b7280",
  faint: "#9ca3af",
  errorBg: "#fee2e2",
  errorBorder: "#fca5a5",
  errorText: "#991b1b",
  successBg: "#d1fae5",
  infoBg: "#eff6ff",
  infoBorder: "#bfdbfe",
  infoText: "#1e40af",
  warningBg: "#fffbeb",
  warningBorder: "#fcd34d",
  warningText: "#92400e",
  orange: "#f59e0b",
};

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
function Input({ id, type = "text", value, onChange, placeholder, style = {}, readOnly, min, step, hasError, onKeyDown }) {
  return (
    <input id={id} type={type} value={value} onChange={onChange} placeholder={placeholder} readOnly={readOnly} min={min} step={step} onKeyDown={onKeyDown}
      style={{ width: "100%", padding: "9px 12px", border: `0.5px solid ${hasError ? C.errorBorder : C.border}`, borderRadius: 6, fontSize: 14, color: readOnly ? C.muted : C.text, background: readOnly ? C.bg : hasError ? "#fff5f5" : C.surface, boxSizing: "border-box", outline: "none", ...style }}
      onFocus={(e) => { if (!readOnly) { e.target.style.borderColor = hasError ? C.errorBorder : C.navy; e.target.style.boxShadow = `0 0 0 3px ${hasError ? "rgba(220,38,38,0.1)" : "rgba(26,58,92,0.1)"}`; } }}
      onBlur={(e) => { e.target.style.borderColor = hasError ? C.errorBorder : C.border; e.target.style.boxShadow = "none"; }}
    />
  );
}
function Select({ value, onChange, children, style = {}, hasError }) {
  return (
    <select value={value} onChange={onChange} style={{ width: "100%", padding: "9px 12px", border: `0.5px solid ${hasError ? C.errorBorder : C.border}`, borderRadius: 6, fontSize: 14, color: C.text, background: hasError ? "#fff5f5" : C.surface, boxSizing: "border-box", outline: "none", cursor: "pointer", ...style }}>
      {children}
    </select>
  );
}
function SectionBox({ title, children }) {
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
  const map = { success: { bg: C.successBg, border: C.greenBorder, color: C.greenText }, error: { bg: C.errorBg, border: C.errorBorder, color: C.errorText }, warning: { bg: C.warningBg, border: C.warningBorder, color: C.warningText } };
  const s = map[type] || map.error;
  return <div style={{ padding: "12px 14px", borderRadius: 8, border: `0.5px solid ${s.border}`, background: s.bg, marginBottom: 16, fontSize: 13, color: s.color }}>{children}</div>;
}
function BtnRow({ onBack, onNext, onSave, isLoading, nextLabel = "Next" }) {
  return (
    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: 24, paddingTop: 16, borderTop: `0.5px solid ${C.border}` }}>
      <button onClick={onBack} style={{ padding: "10px 24px", background: C.surface, color: C.text, border: `0.5px solid ${C.border}`, borderRadius: 6, fontSize: 14, cursor: "pointer" }}>Back</button>
      {onSave ? (
        <button onClick={onSave} disabled={isLoading} style={{ padding: "10px 24px", background: isLoading ? "#86b5a8" : C.green, color: "#fff", border: "none", borderRadius: 6, fontSize: 14, fontWeight: 500, cursor: isLoading ? "not-allowed" : "pointer", display: "flex", alignItems: "center", gap: 8 }}>
          {isLoading && <svg width="14" height="14" viewBox="0 0 14 14" fill="none" style={{ animation: "spin 0.8s linear infinite" }}><circle cx="7" cy="7" r="5.5" stroke="rgba(255,255,255,0.4)" strokeWidth="2" /><path d="M7 1.5A5.5 5.5 0 0 1 12.5 7" stroke="white" strokeWidth="2" strokeLinecap="round" /></svg>}
          {isLoading ? "Saving…" : "Save changes"}
        </button>
      ) : (
        <button onClick={onNext} style={{ padding: "10px 24px", background: C.navy, color: "#fff", border: "none", borderRadius: 6, fontSize: 14, fontWeight: 500, cursor: "pointer" }}>{nextLabel}</button>
      )}
    </div>
  );
}
function StatusBadge({ status }) {
  const map = {
    ACTIVE: { bg: C.successBg, color: C.greenText, border: C.greenBorder, label: "Active" },
    EXPIRED: { bg: C.errorBg, color: C.errorText, border: C.errorBorder, label: "Expired" },
    SCHEDULED: { bg: C.infoBg, color: C.infoText, border: C.infoBorder, label: "Scheduled" },
    INACTIVE: { bg: C.warningBg, color: C.warningText, border: C.warningBorder, label: "Inactive" },
  };
  const s = map[status] || map.ACTIVE;
  return <span style={{ fontSize: 11, fontWeight: 600, padding: "3px 9px", borderRadius: 20, background: s.bg, color: s.color, border: `0.5px solid ${s.border}`, textTransform: "uppercase", letterSpacing: "0.05em" }}>{s.label}</span>;
}
function TypeBadge({ discountType }) {
  const map = {
    fixed_price: { bg: C.infoBg, color: C.infoText, border: C.infoBorder, label: "Fixed price" },
    buy_x_for_y: { bg: C.successBg, color: C.greenText, border: C.greenBorder, label: "Buy X for Y" },
    percentage: { bg: "#fef9c3", color: "#854d0e", border: "#fde047", label: "% off" },
    fixed_amount_off: { bg: C.bg, color: C.muted, border: C.border, label: "Amount off" },
    buy_x_get_y: { bg: "#fae8ff", color: "#7e22ce", border: "#d8b4fe", label: "BXGY" },
    bogo: { bg: "#fae8ff", color: "#7e22ce", border: "#d8b4fe", label: "BOGO" },
    tiered_percentage: { bg: "#fff7ed", color: "#9a3412", border: "#fed7aa", label: "Tiered %" },
    spend_x_get_discount: { bg: C.bg, color: C.muted, border: C.border, label: "Spend & save" },
    free_shipping: { bg: C.bg, color: C.muted, border: C.border, label: "Free shipping" },
    tiered_buy_x_for_y: { bg: C.navyLight, color: C.navy, border: C.infoBorder, label: "Tiered bundle" },
    gift_with_purchase: { bg: "#fdf4ff", color: "#7e22ce", border: "#e9d5ff", label: "Gift" },
    order_discount: { bg: "#fef9c3", color: "#854d0e", border: "#fde047", label: "Order" },
  };
  const s = map[discountType] || { bg: C.bg, color: C.muted, border: C.border, label: discountType ?? "?" };
  return <span style={{ fontSize: 10, fontWeight: 600, padding: "2px 8px", borderRadius: 20, background: s.bg, color: s.color, border: `0.5px solid ${s.border}`, textTransform: "uppercase", letterSpacing: "0.05em" }}>{s.label}</span>;
}

// ─── Tag input ─────────────────────────────────────────────────────────────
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
        <Input value={input} onChange={(e) => setInput(e.target.value)} placeholder={placeholder}
          onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); commit(); } }} style={{ marginBottom: 0 }} />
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

// ─── Customer Eligibility Section ──────────────────────────────────────────
function CustomerEligibilitySection({
  customerEligibility, setCustomerEligibility,
  specificCustomerEmails, setSpecificCustomerEmails,
  customerSegmentId, setCustomerSegmentId,
  customerSegments,
  errors = {},
}) {
  return (
    <SectionBox title="Customer eligibility">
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
              ⚠ Customer segments are unavailable. To enable this feature, add the <strong>read_customers</strong> scope to your app in <code>shopify.app.toml</code> and redeploy.
            </div>
          ) : (
            <>
              <Label required>Select segment</Label>
              <Select
                value={customerSegmentId}
                onChange={(e) => setCustomerSegmentId(e.target.value)}
                hasError={!!errors.customerSegmentId}
              >
                <option value="">— Select a customer segment —</option>
                {customerSegments.map((seg) => (
                  <option key={seg.id} value={seg.id}>{seg.name}</option>
                ))}
              </Select>
              {errors.customerSegmentId && <FieldError>{errors.customerSegmentId}</FieldError>}
            </>
          )}
        </div>
      )}
    </SectionBox>
  );
}

// ─── Product Eligibility Section ───────────────────────────────────────────
function ProductEligibilitySection({
  eligibilityType, setEligibilityType,
  collectionId, setCollectionId,
  manualProductIds, setManualProductIds,
  collections, products,
  errors = {},
}) {
  const toggleProduct = (id) =>
    setManualProductIds((prev) => prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]);

  return (
    <SectionBox title="Eligible products">
      <RadioRow
        checked={eligibilityType === "collection"}
        onChange={() => setEligibilityType("collection")}
        label="Products in a specific collection"
        description="All products in the selected collection will be eligible."
      />
      {eligibilityType === "collection" && (
        <div style={{ paddingLeft: 26, marginBottom: 12 }}>
          <Label required>Select collection</Label>
          <Select
            value={collectionId}
            onChange={(e) => setCollectionId(e.target.value)}
            hasError={!!errors.collectionId}
          >
            <option value="">— Select a collection —</option>
            {collections.map((c) => <option key={c.id} value={c.id}>{c.title}</option>)}
          </Select>
          {errors.collectionId && <FieldError>{errors.collectionId}</FieldError>}
          <HelperText>Only products in this collection will receive the discount.</HelperText>
        </div>
      )}

      <RadioRow
        checked={eligibilityType === "manual_products"}
        onChange={() => setEligibilityType("manual_products")}
        label="Select products manually"
        description="Choose specific products to include."
      />
      {eligibilityType === "manual_products" && (
        <div style={{ paddingLeft: 26, marginBottom: 12 }}>
          {errors.manualProductIds && <FieldError style={{ marginBottom: 8 }}>{errors.manualProductIds}</FieldError>}
          <div style={{ display: "flex", flexDirection: "column", gap: 6, maxHeight: 260, overflowY: "auto", border: `0.5px solid ${errors.manualProductIds ? C.errorBorder : C.border}`, borderRadius: 6, padding: "8px 10px" }}>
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
    </SectionBox>
  );
}

// ─── Edit Sidebar ──────────────────────────────────────────────────────────
const EDIT_STEPS = [
  { label: "Discount method", sub: "Automatic or code" },
  { label: "Product eligibility", sub: "Choose eligible products" },
  { label: "Customer eligibility", sub: "Who can use this discount" },
  { label: "Discount values", sub: "Define amounts or quantities" },
  { label: "Additional settings", sub: "Validity, limits and more" },
  { label: "Review & save", sub: "Confirm your changes" },
];

function EditSidebar({ step, setStep }) {
  return (
    <div style={{ width: 240, minWidth: 240, background: C.surface, borderRight: `0.5px solid ${C.border}`, display: "flex", flexDirection: "column" }}>
      <div style={{ fontSize: 11, fontWeight: 600, color: C.faint, textTransform: "uppercase", letterSpacing: "0.08em", padding: "16px 20px 12px", borderBottom: `0.5px solid ${C.border}` }}>Edit discount</div>
      <div style={{ padding: "8px 12px", flex: 1 }}>
        {EDIT_STEPS.map((s, i) => {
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
          <span style={{ fontSize: 11, color: C.faint, fontWeight: 500 }}>Step {step + 1} of {EDIT_STEPS.length}</span>
        </div>
        <div style={{ height: 4, background: C.border, borderRadius: 2, overflow: "hidden" }}>
          <div style={{ height: "100%", width: `${((step + 1) / EDIT_STEPS.length) * 100}%`, background: C.navy, borderRadius: 2, transition: "width 0.3s ease" }} />
        </div>
      </div>
    </div>
  );
}

// ─── Edit Steps ────────────────────────────────────────────────────────────
function EditStep0({ method, setMethod, usageLimit, setUsageLimit, onePerCustomer, setOnePerCustomer, title, setTitle, onNext, onCancel, errors = {} }) {
  return (
    <div style={{ background: C.surface, border: `0.5px solid ${C.border}`, borderRadius: 10, padding: "24px 28px" }}>
      <div style={{ fontSize: 16, fontWeight: 600, color: C.text, marginBottom: 4 }}>Discount method</div>
      <div style={{ fontSize: 13, color: C.muted, marginBottom: 20 }}>Update discount title and application method</div>

      {method === "automatic" && (
        <SectionBox title="Discount title">
          <Label htmlFor="editDiscountTitle" required>Title</Label>
          <Input
            id="editDiscountTitle"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="e.g. Summer Sale 10% off"
            hasError={!!errors.title}
          />
          {errors.title && <FieldError>{errors.title}</FieldError>}
          <HelperText>Customers will see this in their cart and at checkout. Leave blank to auto-generate from discount type.</HelperText>
        </SectionBox>
      )}

      <SectionBox title="Application method">
        <RadioRow checked={method === "automatic"} onChange={() => setMethod("automatic")} label="Automatic discount" description="Applied automatically at checkout — no code needed." />
        <RadioRow checked={method === "code"} onChange={() => setMethod("code")} label="Discount code" description="Shoppers enter this code at checkout." />
      </SectionBox>

      <SectionBox title="Usage limit">
        <Label htmlFor="usageLimit">Maximum uses (leave blank for unlimited)</Label>
        <Input id="usageLimit" type="number" value={usageLimit} onChange={(e) => setUsageLimit(e.target.value)} placeholder="e.g. 100" min="1" />
        <HelperText>Leave blank to allow unlimited use.</HelperText>
        <Label>One use per customer</Label>
        <RadioRow checked={onePerCustomer === "no"} onChange={() => setOnePerCustomer("no")} label="No — customers can use this multiple times" />
        <RadioRow checked={onePerCustomer === "yes"} onChange={() => setOnePerCustomer("yes")} label="Yes — limit to once per customer" description="Customers must be logged in." />
      </SectionBox>

      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: 24, paddingTop: 16, borderTop: `0.5px solid ${C.border}` }}>
        <button onClick={onCancel} style={{ padding: "10px 24px", background: C.surface, color: C.text, border: `0.5px solid ${C.border}`, borderRadius: 6, fontSize: 14, cursor: "pointer" }}>Cancel</button>
        <button onClick={onNext} style={{ padding: "10px 24px", background: C.navy, color: "#fff", border: "none", borderRadius: 6, fontSize: 14, fontWeight: 500, cursor: "pointer" }}>Next</button>
      </div>
    </div>
  );
}

function EditStep1({ discountType, collections, products, collectionId, setCollectionId, eligibilityType, setEligibilityType, manualProductIds, setManualProductIds, onNext, onBack, errors = {} }) {
  if (discountType === "order_discount") {
    return (
      <div style={{ background: C.surface, border: `0.5px solid ${C.border}`, borderRadius: 10, padding: "24px 28px" }}>
        <div style={{ fontSize: 16, fontWeight: 600, color: C.text, marginBottom: 4 }}>Product eligibility</div>
        <InfoBox color="blue" title="Order-level discount">This discount applies to <strong>all products</strong> in the cart. Configure exclusions in the next step.</InfoBox>
        <BtnRow onBack={onBack} onNext={onNext} />
      </div>
    );
  }
  return (
    <div style={{ background: C.surface, border: `0.5px solid ${C.border}`, borderRadius: 10, padding: "24px 28px" }}>
      <div style={{ fontSize: 16, fontWeight: 600, color: C.text, marginBottom: 4 }}>Product eligibility</div>
      <div style={{ fontSize: 13, color: C.muted, marginBottom: 20 }}>Choose which products this discount applies to</div>
      <ProductEligibilitySection
        eligibilityType={eligibilityType}
        setEligibilityType={setEligibilityType}
        collectionId={collectionId}
        setCollectionId={setCollectionId}
        manualProductIds={manualProductIds}
        setManualProductIds={setManualProductIds}
        collections={collections}
        products={products}
        errors={errors}
      />
      <BtnRow onBack={onBack} onNext={onNext} />
    </div>
  );
}

function EditStep1b({ customerEligibility, setCustomerEligibility, specificCustomerEmails, setSpecificCustomerEmails, customerSegmentId, setCustomerSegmentId, customerSegments, onNext, onBack, errors = {} }) {
  return (
    <div style={{ background: C.surface, border: `0.5px solid ${C.border}`, borderRadius: 10, padding: "24px 28px" }}>
      <div style={{ fontSize: 16, fontWeight: 600, color: C.text, marginBottom: 4 }}>Customer eligibility</div>
      <div style={{ fontSize: 13, color: C.muted, marginBottom: 20 }}>Who can use this discount?</div>
      <CustomerEligibilitySection
        customerEligibility={customerEligibility}
        setCustomerEligibility={setCustomerEligibility}
        specificCustomerEmails={specificCustomerEmails}
        setSpecificCustomerEmails={setSpecificCustomerEmails}
        customerSegmentId={customerSegmentId}
        setCustomerSegmentId={setCustomerSegmentId}
        customerSegments={customerSegments}
        errors={errors}
      />
      <BtnRow onBack={onBack} onNext={onNext} />
    </div>
  );
}

function EditStep2({
  discountType,
  qty, setQty, totalPrice, setTotalPrice,
  fixedPrice, setFixedPrice,
  percentage, setPercentage,
  amountOff, setAmountOff,
  buyQty, setBuyQty, getQty, setGetQty, getDiscount, setGetDiscount,
  minSpend, setMinSpend,
  tiers, setTiers,
  giftQty, setGiftQty, giftDiscount, setGiftDiscount, repeating, setRepeating,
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
      <div style={{ fontSize: 13, color: C.muted, marginBottom: 20 }}>Update the values for this discount</div>

      {discountType === "fixed_price" && (
        <>
          <InfoBox color="blue" title="How it works">Each eligible product costs exactly <strong>{SYM}{fixedPrice || "X"}</strong>.</InfoBox>
          <Label required>Fixed price per item {SYM}</Label>
          <Input type="number" min="0.01" step="0.01" value={fixedPrice} onChange={(e) => setFixedPrice(e.target.value)} placeholder="e.g. 9.99" style={{ maxWidth: 220 }} hasError={!!errors.fixedPrice} />
          {errors.fixedPrice && <FieldError>{errors.fixedPrice}</FieldError>}
          <HelperText>Each eligible product will cost exactly this price</HelperText>
        </>
      )}

      {discountType === "buy_x_for_y" && (
        <>
          <InfoBox color="blue" title="How it works">Customer adds <strong>{qty || "X"}</strong> items → pays <strong>{SYM}{totalPrice || "Y"} total</strong>.</InfoBox>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 16 }}>
            <div>
              <Label required>Bundle quantity (X)</Label>
              <Input type="number" min="1" value={qty} onChange={(e) => setQty(e.target.value)} placeholder="e.g. 3" hasError={!!errors.qty} />
              {errors.qty && <FieldError>{errors.qty}</FieldError>}
            </div>
            <div>
              <Label required>Bundle price {SYM} (Y)</Label>
              <Input type="number" min="0.01" step="0.01" value={totalPrice} onChange={(e) => setTotalPrice(e.target.value)} placeholder="e.g. 40.00" hasError={!!errors.totalPrice} />
              {errors.totalPrice && <FieldError>{errors.totalPrice}</FieldError>}
            </div>
          </div>
        </>
      )}

      {discountType === "percentage" && (
        <>
          <InfoBox color="blue" title="How it works"><strong>{percentage || "X"}%</strong> off each eligible product.</InfoBox>
          <Label required>Discount percentage (%)</Label>
          <Input type="number" min="1" max="100" value={percentage} onChange={(e) => setPercentage(e.target.value)} placeholder="e.g. 20" style={{ maxWidth: 180 }} hasError={!!errors.percentage} />
          {errors.percentage && <FieldError>{errors.percentage}</FieldError>}
          <HelperText>1–100</HelperText>
        </>
      )}

      {discountType === "fixed_amount_off" && (
        <>
          <InfoBox color="blue" title="How it works"><strong>{SYM}{amountOff || "X"}</strong> off each eligible item.</InfoBox>
          <Label required>Amount off per item {SYM}</Label>
          <Input type="number" min="0.01" step="0.01" value={amountOff} onChange={(e) => setAmountOff(e.target.value)} placeholder="e.g. 5.00" style={{ maxWidth: 220 }} hasError={!!errors.amountOff} />
          {errors.amountOff && <FieldError>{errors.amountOff}</FieldError>}
        </>
      )}

      {discountType === "buy_x_get_y" && (
        <>
          <InfoBox color="blue" title="How it works">Buy <strong>{buyQty || "X"}</strong>, get <strong>{getQty || "Y"}</strong> at <strong>{getDiscount || 100}% off</strong>.</InfoBox>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 16 }}>
            <div><Label required>Buy qty (X)</Label><Input type="number" min="1" value={buyQty} onChange={(e) => setBuyQty(e.target.value)} placeholder="2" hasError={!!errors.buyQty} />{errors.buyQty && <FieldError>{errors.buyQty}</FieldError>}</div>
            <div><Label required>Get qty (Y)</Label><Input type="number" min="1" value={getQty} onChange={(e) => setGetQty(e.target.value)} placeholder="1" hasError={!!errors.getQty} />{errors.getQty && <FieldError>{errors.getQty}</FieldError>}</div>
            <div><Label>Discount on Y (%)</Label><Input type="number" min="1" max="100" value={getDiscount} onChange={(e) => setGetDiscount(e.target.value)} placeholder="100" /><HelperText>100 = free</HelperText></div>
          </div>
        </>
      )}

      {discountType === "bogo" && (
        <>
          <InfoBox color="blue" title="How it works">Buy <strong>{buyQty || "1"}</strong>, get 1 at <strong>{getDiscount || 100}% off</strong>.</InfoBox>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 16 }}>
            <div><Label required>Buy qty</Label><Input type="number" min="1" value={buyQty} onChange={(e) => setBuyQty(e.target.value)} placeholder="1" hasError={!!errors.buyQty} />{errors.buyQty && <FieldError>{errors.buyQty}</FieldError>}</div>
            <div><Label>Discount on 2nd (%)</Label><Input type="number" min="1" max="100" value={getDiscount} onChange={(e) => setGetDiscount(e.target.value)} placeholder="100" /><HelperText>100 = free</HelperText></div>
          </div>
        </>
      )}

      {discountType === "tiered_percentage" && (
        <>
          <InfoBox color="blue" title="How it works">Different % off based on quantity.</InfoBox>
          {tiers.map((tier, i) => (
            <div key={i} style={{ display: "grid", gridTemplateColumns: "1fr 1fr auto", gap: 12, marginBottom: 10, alignItems: "flex-end" }}>
              <div><Label required>Min qty</Label><Input type="number" min="1" value={tier.minQty} onChange={(e) => updateTier(i, "minQty", e.target.value)} placeholder="5" /></div>
              <div><Label required>Discount (%)</Label><Input type="number" min="1" max="100" value={tier.percentage} onChange={(e) => updateTier(i, "percentage", e.target.value)} placeholder="10" /></div>
              {tiers.length > 1 && <button onClick={() => removeTier(i)} style={{ padding: "9px 12px", background: C.errorBg, color: C.errorText, border: `0.5px solid ${C.errorBorder}`, borderRadius: 6, cursor: "pointer" }}>✕</button>}
            </div>
          ))}
          <button onClick={addTier} style={{ padding: "8px 16px", background: C.surface, border: `0.5px solid ${C.border}`, borderRadius: 6, fontSize: 13, cursor: "pointer", color: C.navy }}>+ Add tier</button>
        </>
      )}

      {discountType === "spend_x_get_discount" && (
        <>
          <InfoBox color="blue" title="How it works">Cart reaches <strong>{SYM}{minSpend || "X"}</strong> → <strong>{percentage || "Y"}%</strong> off.</InfoBox>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 16 }}>
            <div><Label required>Min spend {SYM}</Label><Input type="number" min="0.01" step="0.01" value={minSpend} onChange={(e) => setMinSpend(e.target.value)} placeholder="50" hasError={!!errors.minSpend} />{errors.minSpend && <FieldError>{errors.minSpend}</FieldError>}</div>
            <div><Label required>Discount (%)</Label><Input type="number" min="1" max="100" value={percentage} onChange={(e) => setPercentage(e.target.value)} placeholder="15" hasError={!!errors.percentage} />{errors.percentage && <FieldError>{errors.percentage}</FieldError>}</div>
          </div>
        </>
      )}

      {discountType === "free_shipping" && (
        <>
          <InfoBox color="blue" title="How it works">Free shipping when cart reaches <strong>{SYM}{minSpend || "X"}</strong>.</InfoBox>
          <Label required>Minimum order total {SYM}</Label>
          <Input type="number" min="0.01" step="0.01" value={minSpend} onChange={(e) => setMinSpend(e.target.value)} placeholder="30" style={{ maxWidth: 220 }} hasError={!!errors.minSpend} />
          {errors.minSpend && <FieldError>{errors.minSpend}</FieldError>}
        </>
      )}

      {discountType === "tiered_buy_x_for_y" && (
        <>
          <InfoBox color="blue" title="How it works">Multiple bundle tiers.</InfoBox>
          {tiers.map((tier, i) => (
            <div key={i} style={{ display: "grid", gridTemplateColumns: "1fr 1fr auto", gap: 12, marginBottom: 10, alignItems: "flex-end" }}>
              <div><Label required>Bundle qty</Label><Input type="number" min="1" value={tier.minProducts} onChange={(e) => updateTier(i, "minProducts", e.target.value)} placeholder="3" /></div>
              <div><Label required>Bundle price {SYM}</Label><Input type="number" min="0.01" step="0.01" value={tier.fixedPrice} onChange={(e) => updateTier(i, "fixedPrice", e.target.value)} placeholder="30" /></div>
              {tiers.length > 1 && <button onClick={() => removeTier(i)} style={{ padding: "9px 12px", background: C.errorBg, color: C.errorText, border: `0.5px solid ${C.errorBorder}`, borderRadius: 6, cursor: "pointer" }}>✕</button>}
            </div>
          ))}
          <button onClick={addTier} style={{ padding: "8px 16px", background: C.surface, border: `0.5px solid ${C.border}`, borderRadius: 6, fontSize: 13, cursor: "pointer", color: C.navy }}>+ Add tier</button>
        </>
      )}

      {discountType === "gift_with_purchase" && (
        <>
          <InfoBox color="blue" title="How it works">Cart reaches <strong>{SYM}{minSpend || "X"}</strong> → cheapest <strong>{giftQty || "1"}</strong> item(s) become <strong>{giftDiscount === "100" || giftDiscount === 100 ? "free" : `${giftDiscount}% off`}</strong>.</InfoBox>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 16, marginBottom: 16 }}>
            <div><Label required>Min spend {SYM}</Label><Input type="number" min="0.01" step="0.01" value={minSpend} onChange={(e) => setMinSpend(e.target.value)} placeholder="100" hasError={!!errors.minSpend} />{errors.minSpend && <FieldError>{errors.minSpend}</FieldError>}<HelperText>Cart total to unlock gift</HelperText></div>
            <div><Label>Number of gifts</Label><Input type="number" min="1" value={giftQty} onChange={(e) => setGiftQty(e.target.value)} placeholder="1" /></div>
          </div>
          <Label>Gift discount (%)</Label>
          <Input type="number" min="1" max="100" value={giftDiscount} onChange={(e) => setGiftDiscount(e.target.value)} placeholder="100" style={{ maxWidth: 180 }} />
          <HelperText>100 = free</HelperText>
          <SectionBox title="Repeating">
            <RadioRow checked={!repeating} onChange={() => setRepeating(false)} label="One gift per order" />
            <RadioRow checked={!!repeating} onChange={() => setRepeating(true)} label={`Repeat every ${SYM}${minSpend || "X"} spent`} />
          </SectionBox>
        </>
      )}

      {discountType === "order_discount" && (
        <>
          <InfoBox color="blue" title="How it works">Applies a discount to the entire order, skipping excluded collections and tags.</InfoBox>
          <SectionBox title="Discount type">
            <RadioRow checked={orderDiscountKind === "percentage"} onChange={() => setOrderDiscountKind("percentage")} label="Percentage off order total" />
            <RadioRow checked={orderDiscountKind === "fixed_amount"} onChange={() => setOrderDiscountKind("fixed_amount")} label="Fixed amount off order total" />
          </SectionBox>
          {orderDiscountKind === "percentage" ? (
            <div style={{ marginBottom: 16 }}>
              <Label required>Discount percentage (%)</Label>
              <Input type="number" min="1" max="100" value={percentage} onChange={(e) => setPercentage(e.target.value)} placeholder="e.g. 10" style={{ maxWidth: 180 }} hasError={!!errors.percentage} />
              {errors.percentage && <FieldError>{errors.percentage}</FieldError>}
            </div>
          ) : (
            <div style={{ marginBottom: 16 }}>
              <Label required>Amount off order {SYM}</Label>
              <Input type="number" min="0.01" step="0.01" value={amountOff} onChange={(e) => setAmountOff(e.target.value)} placeholder="e.g. 15.00" style={{ maxWidth: 220 }} hasError={!!errors.amountOff} />
              {errors.amountOff && <FieldError>{errors.amountOff}</FieldError>}
            </div>
          )}
          <div style={{ marginBottom: 16 }}>
            <Label>Minimum cart total {SYM} (optional)</Label>
            <Input type="number" min="0" step="0.01" value={minSpend} onChange={(e) => setMinSpend(e.target.value)} placeholder="e.g. 50" style={{ maxWidth: 260 }} />
          </div>
          <SectionBox title="Exclude collections">
            <div style={{ fontSize: 12, color: C.muted, marginBottom: 12 }}>Products in these collections will <strong>not</strong> receive the discount.</div>
            <div style={{ display: "flex", flexDirection: "column", gap: 8, maxHeight: 220, overflowY: "auto" }}>
              {collections.map((c) => {
                const checked = excludedCollectionIds.includes(c.id);
                return (
                  <label key={c.id} style={{ display: "flex", alignItems: "center", gap: 10, cursor: "pointer", padding: "8px 10px", borderRadius: 6, background: checked ? C.navyLight : "transparent", border: `0.5px solid ${checked ? C.navy : C.border}` }}>
                    <input type="checkbox" checked={checked} onChange={() => toggleColl(c.id)} style={{ accentColor: C.navy }} />
                    <span style={{ fontSize: 13, color: checked ? C.navy : C.text, fontWeight: checked ? 600 : 400 }}>{c.title}</span>
                  </label>
                );
              })}
            </div>
          </SectionBox>
          <SectionBox title="Exclude by product tag">
            <TagInput tags={excludedTags} onAdd={(tag) => setExcludedTags((p) => [...p, tag])} onRemove={(tag) => setExcludedTags((p) => p.filter((t) => t !== tag))} placeholder="e.g. combo, device" />
          </SectionBox>
        </>
      )}

      <BtnRow onBack={onBack} onNext={onNext} />
    </div>
  );
}

function EditStep3({ startDate, setStartDate, endDate, setEndDate, combinesWith, setCombinesWith, onNext, onBack }) {
  const toggle = (k) => setCombinesWith((prev) => ({ ...prev, [k]: !prev[k] }));
  const rows = [
    ["productDiscounts", "Other product discounts", "Allow multiple product discounts to stack on the same cart line."],
    ["orderDiscounts", "Order discounts", "Combine with discounts applied to the whole order."],
    ["shippingDiscounts", "Shipping discounts", "Combine with free or discounted shipping."],
  ];
  return (
    <div style={{ background: C.surface, border: `0.5px solid ${C.border}`, borderRadius: 10, padding: "24px 28px" }}>
      <div style={{ fontSize: 16, fontWeight: 600, color: C.text, marginBottom: 4 }}>Additional settings</div>
      <SectionBox title="Discount validity">
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 16 }}>
          <div><Label htmlFor="startDate">Start date</Label><Input id="startDate" type="date" value={startDate} onChange={(e) => setStartDate(e.target.value)} /><HelperText>Leave blank to start immediately</HelperText></div>
          <div><Label htmlFor="endDate">End date</Label><Input id="endDate" type="date" value={endDate} onChange={(e) => setEndDate(e.target.value)} /><HelperText>Leave blank for no expiry</HelperText></div>
        </div>
      </SectionBox>
      <SectionBox title="Combines with">
        <div style={{ fontSize: 12, color: C.muted, marginBottom: 12, lineHeight: 1.5 }}>Choose which other discounts this one can stack with at checkout.</div>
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
      </SectionBox>
      <BtnRow onBack={onBack} onNext={onNext} />
    </div>
  );
}

function EditStep4({ discountType, method, collectionId, eligibilityType, manualProductIds, collections, products, customerEligibility, specificCustomerEmails, customerSegmentId, customerSegments, qty, totalPrice, fixedPrice, percentage, amountOff, buyQty, getQty, getDiscount, minSpend, tiers, giftQty, giftDiscount, repeating, orderDiscountKind, excludedCollectionIds, excludedTags, usageLimit, onePerCustomer, startDate, endDate, onBack, onSave, isLoading, actionData }) {
  const collectionName = collections.find((c) => c.id === collectionId)?.title ?? "—";
  const eligibilityLabel =
    eligibilityType === "manual_products"
      ? `${manualProductIds.length} product(s) selected`
      : collectionName;
  const customerLabel =
    customerEligibility === "specific_customers" ? `${specificCustomerEmails.length} email(s)`
    : customerEligibility === "customer_segment" ? (customerSegments.find((s) => s.id === customerSegmentId)?.name ?? "Segment")
    : "All customers";

  const cfg = { discountType, fixedPrice, buyXForY: { quantity: qty, price: totalPrice }, percentage, amountOff, buyQty, getQty, getDiscount, minSpend, tiers, giftQty, giftDiscount, repeating, orderDiscountKind, excludedCollectionIds, excludedTags, collectionId, usageLimit, onePerCustomer, eligibilityType, manualProductIds, customerEligibility };
  const detailRows = getDetailRows(cfg, collections);
  const rows = [
    ["Discount type", getTypeLabel(discountType)],
    ["Method", method === "automatic" ? "Automatic" : "Discount code"],
    ["Eligible products", eligibilityLabel],
    ["Customer eligibility", customerLabel],
    ...detailRows.filter(([l]) => l !== "Eligible products" && l !== "Customer eligibility"),
    ["Start date", startDate || "Immediately"],
    ["End date", endDate || "No expiry"],
  ];
  return (
    <div style={{ background: C.surface, border: `0.5px solid ${C.border}`, borderRadius: 10, padding: "24px 28px" }}>
      <div style={{ fontSize: 16, fontWeight: 600, color: C.text, marginBottom: 4 }}>Review changes</div>
      <div style={{ fontSize: 13, color: C.muted, marginBottom: 20 }}>Confirm your updates before saving</div>
      {actionData?.errors?.length > 0 && <Alert type="error">{actionData.errors.map((e, i) => <div key={i}>{e.field}: {e.message}</div>)}</Alert>}
      <div style={{ border: `0.5px solid ${C.border}`, borderRadius: 8, overflow: "hidden", marginBottom: 20 }}>
        <div style={{ background: C.navy, padding: "14px 18px" }}>
          <div style={{ fontSize: 14, fontWeight: 600, color: "#fff" }}>{getTypeLabel(discountType)}</div>
          <div style={{ fontSize: 12, color: "#93c5fd", marginTop: 2 }}>{method === "automatic" ? "Automatic discount" : "Discount code"}</div>
        </div>
        {rows.map(([label, value], i) => (
          <div key={i} style={{ display: "flex", padding: "11px 18px", borderBottom: i < rows.length - 1 ? `0.5px solid ${C.border}` : "none", background: i % 2 === 0 ? C.surface : C.bg }}>
            <span style={{ fontSize: 13, color: C.muted, width: 200, flexShrink: 0 }}>{label}</span>
            <span style={{ fontSize: 13, color: C.text, fontWeight: 500 }}>{value}</span>
          </div>
        ))}
      </div>
      <InfoBox color="green" title="Ready to update">These changes will take effect immediately.</InfoBox>
      <BtnRow onBack={onBack} onSave={onSave} isLoading={isLoading} />
    </div>
  );
}

// ─── Deactivate Modal ──────────────────────────────────────────────────────
function DeactivateModal({ discount, onConfirm, onCancel, isLoading }) {
  return (
    <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.45)", zIndex: 50, display: "flex", alignItems: "center", justifyContent: "center" }}>
      <div style={{ background: C.surface, borderRadius: 12, padding: "28px 32px", maxWidth: 440, width: "90%", boxShadow: "0 20px 60px rgba(0,0,0,0.18)" }}>
        <div style={{ width: 48, height: 48, borderRadius: "50%", background: C.warningBg, border: `0.5px solid ${C.warningBorder}`, display: "flex", alignItems: "center", justifyContent: "center", marginBottom: 16 }}>
          <svg width="22" height="22" viewBox="0 0 22 22" fill="none"><path d="M11 7v5M11 15h.01M21 11a10 10 0 11-20 0 10 10 0 0120 0z" stroke={C.warningText} strokeWidth="1.5" strokeLinecap="round" /></svg>
        </div>
        <div style={{ fontSize: 17, fontWeight: 600, color: C.text, marginBottom: 8 }}>Deactivate discount?</div>
        <div style={{ fontSize: 13, color: C.muted, lineHeight: 1.6, marginBottom: 20 }}>
          You are about to deactivate <strong style={{ color: C.text }}>"{discount.title}"</strong>. The discount will stop applying at checkout. You can reactivate it later.
        </div>
        <div style={{ background: C.warningBg, border: `0.5px solid ${C.warningBorder}`, borderRadius: 8, padding: "10px 14px", marginBottom: 20 }}>
          <div style={{ fontSize: 12, color: C.warningText }}>⚠ Active carts using this discount will no longer receive it after deactivation.</div>
        </div>
        <div style={{ display: "flex", gap: 10, justifyContent: "flex-end" }}>
          <button onClick={onCancel} style={{ padding: "10px 20px", background: C.surface, color: C.text, border: `0.5px solid ${C.border}`, borderRadius: 6, fontSize: 14, cursor: "pointer" }}>Cancel</button>
          <button onClick={onConfirm} disabled={isLoading} style={{ padding: "10px 20px", background: isLoading ? C.warningBorder : C.orange, color: "#fff", border: "none", borderRadius: 6, fontSize: 14, fontWeight: 500, cursor: isLoading ? "not-allowed" : "pointer", display: "flex", alignItems: "center", gap: 8 }}>
            {isLoading && <svg width="13" height="13" viewBox="0 0 14 14" fill="none" style={{ animation: "spin 0.8s linear infinite" }}><circle cx="7" cy="7" r="5.5" stroke="rgba(255,255,255,0.4)" strokeWidth="2" /><path d="M7 1.5A5.5 5.5 0 0 1 12.5 7" stroke="white" strokeWidth="2" strokeLinecap="round" /></svg>}
            {isLoading ? "Deactivating…" : "Deactivate discount"}
          </button>
        </div>
      </div>
    </div>
  );
}

// ─── Delete Modal ──────────────────────────────────────────────────────────
function DeleteModal({ discount, onConfirm, onCancel, isLoading }) {
  return (
    <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.45)", zIndex: 50, display: "flex", alignItems: "center", justifyContent: "center" }}>
      <div style={{ background: C.surface, borderRadius: 12, padding: "28px 32px", maxWidth: 440, width: "90%", boxShadow: "0 20px 60px rgba(0,0,0,0.18)" }}>
        <div style={{ width: 48, height: 48, borderRadius: "50%", background: C.errorBg, border: `0.5px solid ${C.errorBorder}`, display: "flex", alignItems: "center", justifyContent: "center", marginBottom: 16 }}>
          <svg width="22" height="22" viewBox="0 0 22 22" fill="none"><path d="M8 4h6M3 7h16M5 7l1 11a2 2 0 002 2h6a2 2 0 002-2l1-11M9 11v5M13 11v5" stroke={C.errorText} strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>
        </div>
        <div style={{ fontSize: 17, fontWeight: 600, color: C.text, marginBottom: 8 }}>Delete discount?</div>
        <div style={{ fontSize: 13, color: C.muted, lineHeight: 1.6, marginBottom: 20 }}>You are about to permanently delete <strong style={{ color: C.text }}>"{discount.title}"</strong>. This cannot be undone.</div>
        <div style={{ background: C.errorBg, border: `0.5px solid ${C.errorBorder}`, borderRadius: 8, padding: "10px 14px", marginBottom: 20 }}>
          <div style={{ fontSize: 12, color: C.errorText }}>⚠ Active carts using this discount will no longer receive it.</div>
        </div>
        <div style={{ display: "flex", gap: 10, justifyContent: "flex-end" }}>
          <button onClick={onCancel} style={{ padding: "10px 20px", background: C.surface, color: C.text, border: `0.5px solid ${C.border}`, borderRadius: 6, fontSize: 14, cursor: "pointer" }}>Cancel</button>
          <button onClick={onConfirm} disabled={isLoading} style={{ padding: "10px 20px", background: isLoading ? "#fca5a5" : "#dc2626", color: "#fff", border: "none", borderRadius: 6, fontSize: 14, fontWeight: 500, cursor: isLoading ? "not-allowed" : "pointer", display: "flex", alignItems: "center", gap: 8 }}>
            {isLoading && <svg width="13" height="13" viewBox="0 0 14 14" fill="none" style={{ animation: "spin 0.8s linear infinite" }}><circle cx="7" cy="7" r="5.5" stroke="rgba(255,255,255,0.4)" strokeWidth="2" /><path d="M7 1.5A5.5 5.5 0 0 1 12.5 7" stroke="white" strokeWidth="2" strokeLinecap="round" /></svg>}
            {isLoading ? "Deleting…" : "Delete discount"}
          </button>
        </div>
      </div>
    </div>
  );
}

// ─── More Actions Dropdown ─────────────────────────────────────────────────
function MoreActionsMenu({ discount, onDeactivate, onActivate, onDelete }) {
  const [open, setOpen] = useState(false);
  const isActive = discount.status === "ACTIVE";
  return (
    <div style={{ position: "relative" }}>
      <button
        onClick={() => setOpen((v) => !v)}
        style={{ padding: "8px 14px", background: C.surface, color: C.text, border: `0.5px solid ${C.border}`, borderRadius: 6, fontSize: 13, fontWeight: 500, cursor: "pointer", display: "flex", alignItems: "center", gap: 6 }}
      >
        More actions
        <svg width="12" height="12" viewBox="0 0 12 12" fill="none"><path d="M3 5l3 3 3-3" stroke={C.text} strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>
      </button>
      {open && (
        <>
          <div style={{ position: "fixed", inset: 0, zIndex: 39 }} onClick={() => setOpen(false)} />
          <div style={{ position: "absolute", top: "calc(100% + 4px)", right: 0, background: C.surface, border: `0.5px solid ${C.border}`, borderRadius: 8, boxShadow: "0 4px 16px rgba(0,0,0,0.12)", zIndex: 40, minWidth: 180, overflow: "hidden" }}>
            {isActive ? (
              <button
                onClick={() => { setOpen(false); onDeactivate(); }}
                style={{ display: "block", width: "100%", padding: "11px 16px", background: "none", border: "none", textAlign: "left", fontSize: 13, color: C.warningText, cursor: "pointer", fontWeight: 500 }}
                onMouseEnter={(e) => e.currentTarget.style.background = C.warningBg}
                onMouseLeave={(e) => e.currentTarget.style.background = "none"}
              >
                Deactivate
              </button>
            ) : (
              <button
                onClick={() => { setOpen(false); onActivate(); }}
                style={{ display: "block", width: "100%", padding: "11px 16px", background: "none", border: "none", textAlign: "left", fontSize: 13, color: C.greenText, cursor: "pointer", fontWeight: 500 }}
                onMouseEnter={(e) => e.currentTarget.style.background = C.successBg}
                onMouseLeave={(e) => e.currentTarget.style.background = "none"}
              >
                Activate
              </button>
            )}
            <div style={{ height: "0.5px", background: C.border }} />
            <button
              onClick={() => { setOpen(false); onDelete(); }}
              style={{ display: "block", width: "100%", padding: "11px 16px", background: "none", border: "none", textAlign: "left", fontSize: 13, color: C.errorText, cursor: "pointer", fontWeight: 500 }}
              onMouseEnter={(e) => e.currentTarget.style.background = C.errorBg}
              onMouseLeave={(e) => e.currentTarget.style.background = "none"}
            >
              Delete
            </button>
          </div>
        </>
      )}
    </div>
  );
}

// ─── View Panel ────────────────────────────────────────────────────────────
function ViewPanel({ discount, collections, onEdit, onDelete, onDeactivate, onActivate, onClose }) {
  const cfg = discount.config || {};
  const rows = getDetailRows(cfg, collections);
  const allRows = [
    ["Status", <StatusBadge status={discount.status} />],
    ["Discount type", getTypeLabel(cfg.discountType)],
    ...rows,
    ["Starts", discount.startsAt ? new Date(discount.startsAt).toLocaleDateString() : "Immediately"],
    ["Expires", discount.endsAt ? new Date(discount.endsAt).toLocaleDateString() : "No expiry"],
    ["ID", `#${discount.numericId}`],
  ];
  return (
    <div style={{ flex: 1, background: C.surface, borderLeft: `0.5px solid ${C.border}`, display: "flex", flexDirection: "column", overflowY: "auto" }}>
      <div style={{ padding: "20px 28px", borderBottom: `0.5px solid ${C.border}`, display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
        <div>
          <div style={{ fontSize: 16, fontWeight: 600, color: C.text }}>{discount.title}</div>
          <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 4 }}>
            <TypeBadge discountType={cfg.discountType} />
            <span style={{ fontSize: 12, color: C.muted }}>Discount details</span>
          </div>
        </div>
        <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
          <button onClick={onEdit} style={{ padding: "8px 16px", background: C.navy, color: "#fff", border: "none", borderRadius: 6, fontSize: 13, fontWeight: 500, cursor: "pointer" }}>Edit</button>
          <MoreActionsMenu discount={discount} onDeactivate={onDeactivate} onActivate={onActivate} onDelete={onDelete} />
          <button onClick={onClose} style={{ padding: "8px 10px", background: C.surface, color: C.muted, border: `0.5px solid ${C.border}`, borderRadius: 6, fontSize: 18, cursor: "pointer", lineHeight: 1 }}>×</button>
        </div>
      </div>
      <div style={{ padding: "24px 28px" }}>
        <div style={{ border: `0.5px solid ${C.border}`, borderRadius: 8, overflow: "hidden", marginBottom: 20 }}>
          <div style={{ background: C.navy, padding: "14px 18px" }}>
            <div style={{ fontSize: 14, fontWeight: 600, color: "#fff" }}>{getTypeLabel(cfg.discountType)}</div>
            <div style={{ fontSize: 12, color: "#93c5fd", marginTop: 2 }}>{getConfigSummary(cfg, collections)}</div>
          </div>
          {allRows.map(([label, value], i) => (
            <div key={i} style={{ display: "flex", alignItems: "center", padding: "11px 18px", borderBottom: i < allRows.length - 1 ? `0.5px solid ${C.border}` : "none", background: i % 2 === 0 ? C.surface : C.bg }}>
              <span style={{ fontSize: 13, color: C.muted, width: 180, flexShrink: 0 }}>{label}</span>
              <span style={{ fontSize: 13, color: C.text, fontWeight: 500 }}>{value}</span>
            </div>
          ))}
        </div>
        <div style={{ display: "flex", gap: 10, justifyContent: "flex-end" }}>
          <Link to={`/app/discounts/new?type=${cfg.discountType}&skip=1`} style={{ padding: "9px 18px", background: C.surface, color: C.text, border: `0.5px solid ${C.border}`, borderRadius: 6, fontSize: 13, textDecoration: "none", display: "inline-block" }}>+ Duplicate</Link>
          <button onClick={onEdit} style={{ padding: "9px 18px", background: C.navy, color: "#fff", border: "none", borderRadius: 6, fontSize: 13, fontWeight: 500, cursor: "pointer" }}>Edit discount</button>
        </div>
      </div>
    </div>
  );
}

// ─── Discount card ─────────────────────────────────────────────────────────
function DiscountCard({ discount, isSelected, onSelect }) {
  const cfg = discount.config || {};
  return (
    <div onClick={onSelect}
      style={{ padding: "14px 18px", borderBottom: `0.5px solid ${C.border}`, cursor: "pointer", background: isSelected ? C.navyLight : C.surface, borderLeft: `3px solid ${isSelected ? C.navy : "transparent"}`, transition: "all 0.15s" }}
      onMouseEnter={(e) => { if (!isSelected) e.currentTarget.style.background = C.bg; }}
      onMouseLeave={(e) => { if (!isSelected) e.currentTarget.style.background = C.surface; }}>
      <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 8 }}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontSize: 14, fontWeight: 600, color: isSelected ? C.navy : C.text, marginBottom: 4, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{discount.title}</div>
          <div style={{ fontSize: 12, color: C.muted, marginBottom: 6 }}>{getConfigSummary(cfg)}</div>
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <StatusBadge status={discount.status} />
            <TypeBadge discountType={cfg.discountType} />
          </div>
        </div>
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" style={{ flexShrink: 0, marginTop: 2, opacity: isSelected ? 1 : 0.3 }}><path d="M6 4l4 4-4 4" stroke={C.navy} strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>
      </div>
      {(discount.startsAt || discount.endsAt) && (
        <div style={{ fontSize: 11, color: C.faint, marginTop: 6 }}>
          {discount.startsAt && `From ${new Date(discount.startsAt).toLocaleDateString()}`}
          {discount.startsAt && discount.endsAt && " · "}
          {discount.endsAt && `Until ${new Date(discount.endsAt).toLocaleDateString()}`}
        </div>
      )}
    </div>
  );
}

// ─── Validation ────────────────────────────────────────────────────────────
function validateEditStep(step, state, customerSegments = []) {
  const errors = {};
  if (step === 1) {
    if (state.eligibilityType === "collection" && !state.collectionId) {
      errors.collectionId = "Please select a collection.";
    }
    if (state.eligibilityType === "manual_products" && state.manualProductIds.length === 0) {
      errors.manualProductIds = "Please select at least one product.";
    }
  }
  if (step === 2) {
    if (state.customerEligibility === "specific_customers" && state.specificCustomerEmails.length === 0) {
      errors.specificCustomerEmails = "Please add at least one customer email.";
    }
    // Only validate segment selection if segments are actually available
    if (state.customerEligibility === "customer_segment" && customerSegments.length > 0 && !state.customerSegmentId) {
      errors.customerSegmentId = "Please select a customer segment.";
    }
  }
  if (step === 3) {
    const dt = state.discountType;
    if (dt === "fixed_price" && !state.fixedPrice) errors.fixedPrice = "Fixed price is required.";
    if (dt === "buy_x_for_y") {
      if (!state.qty || parseInt(state.qty) < 1) errors.qty = "Bundle quantity is required.";
      if (!state.totalPrice || parseFloat(state.totalPrice) <= 0) errors.totalPrice = "Bundle price is required.";
    }
    if ((dt === "percentage" || dt === "spend_x_get_discount") && (!state.percentage || parseFloat(state.percentage) <= 0)) errors.percentage = "Percentage is required (1–100).";
    if ((dt === "fixed_amount_off" || (dt === "order_discount" && state.orderDiscountKind === "fixed_amount")) && (!state.amountOff || parseFloat(state.amountOff) <= 0)) errors.amountOff = "Amount is required.";
    if ((dt === "spend_x_get_discount" || dt === "free_shipping" || dt === "gift_with_purchase") && (!state.minSpend || parseFloat(state.minSpend) <= 0)) errors.minSpend = "Minimum spend is required.";
    if ((dt === "buy_x_get_y" || dt === "bogo") && (!state.buyQty || parseInt(state.buyQty) < 1)) errors.buyQty = "Buy quantity is required.";
    if (dt === "buy_x_get_y" && (!state.getQty || parseInt(state.getQty) < 1)) errors.getQty = "Get quantity is required.";
    if (dt === "order_discount" && state.orderDiscountKind === "percentage" && (!state.percentage || parseFloat(state.percentage) <= 0)) errors.percentage = "Percentage is required.";
  }
  return errors;
}

// ─── Edit Wizard ───────────────────────────────────────────────────────────
function EditWizard({ discount, collections, products, customerSegments, onClose, onSave, isLoading, actionData }) {
  const cfg = discount.config || {};

  const [editTitle, setEditTitle] = useState(discount.title ?? "");
  const [editStep, setEditStep] = useState(0);
  const [stepErrors, setStepErrors] = useState({});
  const [method, setMethod] = useState("automatic");
  const [usageLimit, setUsageLimit] = useState(String(cfg.usageLimit ?? ""));
  const [onePerCustomer, setOnePerCustomer] = useState(cfg.onePerCustomer ? "yes" : "no");
  // Product eligibility
  const [eligibilityType, setEligibilityType] = useState(cfg.eligibilityType || "collection");
  const [collectionId, setCollectionId] = useState(cfg.collectionId ?? collections[0]?.id ?? "");
  const [manualProductIds, setManualProductIds] = useState(cfg.manualProductIds ?? []);
  // Customer eligibility
  const [customerEligibility, setCustomerEligibility] = useState(cfg.customerEligibility || "all");
  const [specificCustomerEmails, setSpecificCustomerEmails] = useState(cfg.specificCustomerEmails ?? []);
  const [customerSegmentId, setCustomerSegmentId] = useState(cfg.customerSegmentId ?? "");
  // Discount values
  const [fixedPrice, setFixedPrice] = useState(String(cfg.fixedPrice ?? ""));
  const [qty, setQty] = useState(String(cfg.buyXForY?.quantity ?? ""));
  const [totalPrice, setTotalPrice] = useState(String(cfg.buyXForY?.price ?? ""));
  const [percentage, setPercentage] = useState(String(cfg.percentage ?? ""));
  const [amountOff, setAmountOff] = useState(String(cfg.amountOff ?? ""));
  const [buyQty, setBuyQty] = useState(String(cfg.buyQty ?? "1"));
  const [getQty, setGetQty] = useState(String(cfg.getQty ?? "1"));
  const [getDiscount, setGetDiscount] = useState(String(cfg.getDiscount ?? "100"));
  const [minSpend, setMinSpend] = useState(String(cfg.minSpend ?? ""));
  const [tiers, setTiers] = useState(cfg.tiers?.length ? cfg.tiers : [{ minQty: "", percentage: "", minProducts: "", fixedPrice: "" }]);
  const [giftQty, setGiftQty] = useState(String(cfg.giftQty ?? "1"));
  const [giftDiscount, setGiftDiscount] = useState(String(cfg.giftDiscount ?? "100"));
  const [repeating, setRepeating] = useState(cfg.repeating ?? false);
  const [orderDiscountKind, setOrderDiscountKind] = useState(cfg.orderDiscountKind ?? "percentage");
  const [excludedCollectionIds, setExcludedCollectionIds] = useState(cfg.excludedCollectionIds ?? []);
  const [excludedTags, setExcludedTags] = useState(cfg.excludedTags ?? []);
  const [startDate, setStartDate] = useState(discount.startsAt ? discount.startsAt.substring(0, 10) : "");
  const [endDate, setEndDate] = useState(discount.endsAt ? discount.endsAt.substring(0, 10) : "");
  const [combinesWith, setCombinesWith] = useState({
    productDiscounts: cfg.combinesWith?.productDiscounts ?? true,
    orderDiscounts: cfg.combinesWith?.orderDiscounts ?? false,
    shippingDiscounts: cfg.combinesWith?.shippingDiscounts ?? false,
  });

  const state = { eligibilityType, collectionId, manualProductIds, customerEligibility, specificCustomerEmails, customerSegmentId, discountType: cfg.discountType, fixedPrice, qty, totalPrice, percentage, amountOff, buyQty, getQty, getDiscount, minSpend, orderDiscountKind };

  const next = () => {
    const errors = validateEditStep(editStep, state, customerSegments);
    if (Object.keys(errors).length > 0) { setStepErrors(errors); return; }
    setStepErrors({});
    setEditStep((s) => Math.min(s + 1, 5));
  };
  const prev = () => { setStepErrors({}); setEditStep((s) => Math.max(s - 1, 0)); };

  const handleSave = () => {
    onSave({
      discountId: discount.id,
      discountType: cfg.discountType,
      title: editTitle.trim() || null,
      method, usageLimit, onePerCustomer,
      eligibilityType, collectionId, manualProductIds,
      customerEligibility, specificCustomerEmails, customerSegmentId,
      fixedPrice, qty, totalPrice,
      percentage, amountOff, buyQty, getQty, getDiscount,
      minSpend, tiers, giftQty, giftDiscount, repeating,
      orderDiscountKind, excludedCollectionIds, excludedTags,
      startDate, endDate,
      combinesWith,
    });
  };

  return (
    <div style={{ position: "fixed", inset: 0, background: C.bg, zIndex: 40, display: "flex", flexDirection: "column" }}>
      <style>{`@keyframes spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }`}</style>
      <div style={{ background: C.surface, borderBottom: `0.5px solid ${C.border}`, padding: "14px 28px", display: "flex", alignItems: "center", gap: 14 }}>
        <button onClick={onClose} style={{ background: "none", border: "none", cursor: "pointer", color: C.muted, fontSize: 20, lineHeight: 1, padding: 0 }}>←</button>
        <div>
          <div style={{ fontSize: 15, fontWeight: 600, color: C.text }}>Edit: {discount.title}</div>
          <div style={{ fontSize: 12, color: C.muted }}>#{discount.numericId} · {getTypeLabel(cfg.discountType)}</div>
        </div>
      </div>
      <div style={{ flex: 1, display: "flex", overflow: "hidden" }}>
        <EditSidebar step={editStep} setStep={setEditStep} />
        <div style={{ flex: 1, padding: "32px 40px", maxWidth: 780, overflowY: "auto" }}>
          <div style={{ marginBottom: 24 }}>
            <h1 style={{ fontSize: 20, fontWeight: 600, color: C.text, margin: "0 0 4px" }}>Edit discount</h1>
            <p style={{ fontSize: 13, color: C.muted, margin: 0 }}>{EDIT_STEPS[editStep].sub}</p>
          </div>
          {editStep === 0 && <EditStep0 method={method} setMethod={setMethod} usageLimit={usageLimit} setUsageLimit={setUsageLimit} onePerCustomer={onePerCustomer} setOnePerCustomer={setOnePerCustomer} title={editTitle} setTitle={setEditTitle} onNext={next} onCancel={onClose} errors={stepErrors} />}
          {editStep === 1 && <EditStep1 discountType={cfg.discountType} collections={collections} products={products} collectionId={collectionId} setCollectionId={setCollectionId} eligibilityType={eligibilityType} setEligibilityType={setEligibilityType} manualProductIds={manualProductIds} setManualProductIds={setManualProductIds} onNext={next} onBack={prev} errors={stepErrors} />}
          {editStep === 2 && <EditStep1b customerEligibility={customerEligibility} setCustomerEligibility={setCustomerEligibility} specificCustomerEmails={specificCustomerEmails} setSpecificCustomerEmails={setSpecificCustomerEmails} customerSegmentId={customerSegmentId} setCustomerSegmentId={setCustomerSegmentId} customerSegments={customerSegments} onNext={next} onBack={prev} errors={stepErrors} />}
          {editStep === 3 && (
            <EditStep2
              discountType={cfg.discountType}
              qty={qty} setQty={setQty} totalPrice={totalPrice} setTotalPrice={setTotalPrice}
              fixedPrice={fixedPrice} setFixedPrice={setFixedPrice}
              percentage={percentage} setPercentage={setPercentage}
              amountOff={amountOff} setAmountOff={setAmountOff}
              buyQty={buyQty} setBuyQty={setBuyQty} getQty={getQty} setGetQty={setGetQty}
              getDiscount={getDiscount} setGetDiscount={setGetDiscount}
              minSpend={minSpend} setMinSpend={setMinSpend}
              tiers={tiers} setTiers={setTiers}
              giftQty={giftQty} setGiftQty={setGiftQty} giftDiscount={giftDiscount} setGiftDiscount={setGiftDiscount}
              repeating={repeating} setRepeating={setRepeating}
              orderDiscountKind={orderDiscountKind} setOrderDiscountKind={setOrderDiscountKind}
              excludedCollectionIds={excludedCollectionIds} setExcludedCollectionIds={setExcludedCollectionIds}
              excludedTags={excludedTags} setExcludedTags={setExcludedTags}
              collections={collections}
              onNext={next} onBack={prev}
              errors={stepErrors}
            />
          )}
          {editStep === 4 && <EditStep3 startDate={startDate} setStartDate={setStartDate} endDate={endDate} setEndDate={setEndDate} combinesWith={combinesWith} setCombinesWith={setCombinesWith} onNext={next} onBack={prev} />}
          {editStep === 5 && (
            <EditStep4
              discountType={cfg.discountType} method={method} collectionId={collectionId}
              eligibilityType={eligibilityType} manualProductIds={manualProductIds}
              collections={collections} products={products}
              customerEligibility={customerEligibility} specificCustomerEmails={specificCustomerEmails}
              customerSegmentId={customerSegmentId} customerSegments={customerSegments}
              qty={qty} totalPrice={totalPrice} fixedPrice={fixedPrice}
              percentage={percentage} amountOff={amountOff}
              buyQty={buyQty} getQty={getQty} getDiscount={getDiscount}
              minSpend={minSpend} tiers={tiers}
              giftQty={giftQty} giftDiscount={giftDiscount} repeating={repeating}
              orderDiscountKind={orderDiscountKind} excludedCollectionIds={excludedCollectionIds} excludedTags={excludedTags}
              usageLimit={usageLimit} onePerCustomer={onePerCustomer}
              startDate={startDate} endDate={endDate}
              onBack={prev} onSave={handleSave} isLoading={isLoading} actionData={actionData}
            />
          )}
        </div>
      </div>
    </div>
  );
}

// ─── Styled dropdown (replaces native <select>) ────────────────────────────
function Dropdown({ value, onChange, options, width = 160, ariaLabel }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  useEffect(() => {
    const h = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    document.addEventListener("mousedown", h);
    return () => document.removeEventListener("mousedown", h);
  }, []);
  const current = options.find((o) => o.value === value);
  return (
    <div ref={ref} style={{ position: "relative", width }}>
      <button type="button" aria-label={ariaLabel} onClick={() => setOpen((v) => !v)}
        style={{ width: "100%", display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, padding: "8px 12px", border: `0.5px solid ${open ? C.navy : C.border}`, borderRadius: 8, fontSize: 13, color: C.text, background: C.surface, cursor: "pointer", outline: "none", boxShadow: open ? "0 0 0 3px rgba(26,58,92,0.1)" : "none" }}>
        <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{current?.label ?? "Select"}</span>
        <svg width="12" height="12" viewBox="0 0 12 12" fill="none" style={{ flexShrink: 0, transform: open ? "rotate(180deg)" : "none", transition: "transform 0.15s" }}>
          <path d="M3 5l3 3 3-3" stroke={C.muted} strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
      {open && (
        <div style={{ position: "absolute", top: "calc(100% + 4px)", left: 0, minWidth: "100%", zIndex: 30, background: C.surface, border: `0.5px solid ${C.border}`, borderRadius: 8, boxShadow: "0 6px 20px rgba(0,0,0,0.12)", overflow: "hidden", padding: 4, maxHeight: 280, overflowY: "auto" }}>
          {options.map((o) => {
            const sel = o.value === value;
            return (
              <button key={o.value} type="button" onClick={() => { onChange(o.value); setOpen(false); }}
                style={{ width: "100%", textAlign: "left", padding: "8px 10px", border: "none", borderRadius: 6, fontSize: 13, cursor: "pointer", background: sel ? C.navy : "transparent", color: sel ? "#fff" : C.text, fontWeight: sel ? 600 : 400, display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, whiteSpace: "nowrap" }}
                onMouseEnter={(e) => { if (!sel) e.currentTarget.style.background = C.navyLight; }}
                onMouseLeave={(e) => { if (!sel) e.currentTarget.style.background = "transparent"; }}>
                {o.label}
                {sel && <svg width="12" height="12" viewBox="0 0 12 12" fill="none"><path d="M2 6L4.5 8.5L10 3" stroke="#fff" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" /></svg>}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

// ─── Listing toolbar (search / filter / sort) ──────────────────────────────
function ListToolbar({ query, setQuery, statusFilter, setStatusFilter, typeFilter, setTypeFilter, sortKey, setSortKey, typeOptions }) {
  const base = { padding: "8px 12px", border: `0.5px solid ${C.border}`, borderRadius: 8, fontSize: 13, color: C.text, background: C.surface, outline: "none" };
  return (
    <div style={{ display: "flex", flexWrap: "wrap", gap: 10, alignItems: "center", padding: "14px 20px", borderBottom: `0.5px solid ${C.border}`, background: C.surface }}>
      <div style={{ position: "relative", flex: "1 1 240px", minWidth: 200 }}>
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none" style={{ position: "absolute", left: 11, top: "50%", transform: "translateY(-50%)" }}>
          <circle cx="7" cy="7" r="5" stroke={C.faint} strokeWidth="1.5" /><path d="M11 11l3 3" stroke={C.faint} strokeWidth="1.5" strokeLinecap="round" />
        </svg>
        <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search by name or type…" style={{ ...base, width: "100%", paddingLeft: 32, boxSizing: "border-box" }} />
      </div>
      <Dropdown
        ariaLabel="Filter by status"
        value={statusFilter}
        onChange={setStatusFilter}
        width={150}
        options={[
          { value: "ALL", label: "All statuses" },
          { value: "ACTIVE", label: "Active" },
          { value: "EXPIRED", label: "Expired" },
          { value: "SCHEDULED", label: "Scheduled" },
        ]}
      />
      <Dropdown
        ariaLabel="Filter by type"
        value={typeFilter}
        onChange={setTypeFilter}
        width={170}
        options={[{ value: "ALL", label: "All types" }, ...typeOptions.map((t) => ({ value: t, label: getTypeLabel(t) }))]}
      />
      <Dropdown
        ariaLabel="Sort"
        value={sortKey}
        onChange={setSortKey}
        width={150}
        options={[
          { value: "created_desc", label: "Newest first" },
          { value: "created_asc", label: "Oldest first" },
          { value: "name_asc", label: "Name A-Z" },
          { value: "name_desc", label: "Name Z-A" },
          { value: "status", label: "Status" },
        ]}
      />
    </div>
  );
}

// ─── Discounts table ───────────────────────────────────────────────────────
function DiscountsTable({ rows, selectedIds, toggleOne, toggleAll, allSelected, onRowClick, openId }) {
  const th = { textAlign: "left", fontSize: 11, fontWeight: 600, color: C.faint, textTransform: "uppercase", letterSpacing: "0.05em", padding: "11px 16px", borderBottom: `0.5px solid ${C.border}`, whiteSpace: "nowrap", background: C.bg, position: "sticky", top: 0, zIndex: 1 };
  const td = { padding: "13px 16px", fontSize: 13, color: C.text, borderBottom: `0.5px solid ${C.border}`, verticalAlign: "middle" };
  return (
    <table style={{ width: "100%", borderCollapse: "collapse" }}>
      <thead>
        <tr>
          <th style={{ ...th, width: 44 }}>
            <input type="checkbox" checked={allSelected} onChange={toggleAll} style={{ accentColor: C.navy, cursor: "pointer" }} />
          </th>
          <th style={th}>Name</th>
          <th style={th}>Type</th>
          <th style={th}>Value</th>
          <th style={th}>Status</th>
          <th style={th}>Validity</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((d) => {
          const cfg = d.config || {};
          const sel = selectedIds.includes(d.id);
          const isOpen = openId === d.id;
          const baseBg = isOpen ? C.navyLight : sel ? "#f5f9ff" : C.surface;
          return (
            <tr key={d.id} onClick={() => onRowClick(d)} style={{ cursor: "pointer", background: baseBg, transition: "background 0.12s" }}
              onMouseEnter={(e) => { if (!isOpen) e.currentTarget.style.background = C.bg; }}
              onMouseLeave={(e) => { if (!isOpen) e.currentTarget.style.background = baseBg; }}>
              <td style={td} onClick={(e) => { e.stopPropagation(); toggleOne(d.id); }}>
                <input type="checkbox" checked={sel} readOnly style={{ accentColor: C.navy, cursor: "pointer" }} />
              </td>
              <td style={{ ...td, fontWeight: 600, maxWidth: 280 }}>
                <div style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{d.title}</div>
              </td>
              <td style={td}><TypeBadge discountType={cfg.discountType} /></td>
              <td style={{ ...td, color: C.muted }}>{getConfigSummary(cfg)}</td>
              <td style={td}><StatusBadge status={d.status} /></td>
              <td style={{ ...td, color: C.faint, fontSize: 12, whiteSpace: "nowrap" }}>
                {d.startsAt ? new Date(d.startsAt).toLocaleDateString() : "—"}
                {d.endsAt ? ` → ${new Date(d.endsAt).toLocaleDateString()}` : ""}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

// ─── Main component ────────────────────────────────────────────────────────
export default function DiscountsPage() {
  const { discounts: initialDiscounts, collections, products, customerSegments, currencyCode } = useLoaderData();
  setCur(currencyCode);
  const actionData = useActionData();
  const submit = useSubmit();
  const navigation = useNavigation();
  const isLoading = navigation.state === "submitting";

  const [discounts, setDiscounts] = useState(initialDiscounts);
  const [selected, setSelected] = useState(null);
  const [editing, setEditing] = useState(null);
  const [deleting, setDeleting] = useState(null);
  const [deactivating, setDeactivating] = useState(null);
  const [toast, setToast] = useState(null);
  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState("ALL");
  const [typeFilter, setTypeFilter] = useState("ALL");
  const [sortKey, setSortKey] = useState("created_desc");
  const [selectedIds, setSelectedIds] = useState([]);

  const showToast = (type, message) => {
    setToast({ type, message });
    setTimeout(() => setToast(null), 3500);
  };

  // ── Handle action results ONCE per submission ─────────────────────────────
  // (Running these during render caused the toast to re-fire in a loop and the
  //  slide-over to stay open. An effect guarded by processedRef fixes both.)
  const processedRef = useRef(null);
  useEffect(() => {
    if (!actionData || actionData === processedRef.current) return;
    processedRef.current = actionData;
    if (!actionData.success) return;

    if (actionData.intent === "delete") {
      showToast("success", "Discount deleted successfully.");
      setDiscounts((prev) => prev.filter((d) => d.id !== deleting?.id));
      setSelected(null);
      setDeleting(null);
    } else if (actionData.intent === "update") {
      showToast("success", "Discount updated successfully.");
      setEditing(null);
      setSelected(null);
    } else if (actionData.intent === "deactivate") {
      showToast("success", "Discount deactivated.");
      setDiscounts((prev) => prev.map((d) => (d.id === deactivating?.id ? { ...d, status: "EXPIRED" } : d)));
      setDeactivating(null);
      setSelected(null); // closes the slide-over
    } else if (actionData.intent === "activate") {
      const id = selected?.id;
      showToast("success", "Discount activated.");
      setDiscounts((prev) => prev.map((d) => (d.id === id ? { ...d, status: "ACTIVE" } : d)));
      setSelected(null);
    } else if (actionData.intent && actionData.intent.startsWith("bulk-")) {
      const kind = actionData.intent.replace("bulk-", "");
      const ids = actionData.ids || [];
      const word = kind === "activate" ? "activated" : kind === "deactivate" ? "deactivated" : "deleted";
      showToast("success", `${actionData.count ?? ids.length} discount(s) ${word}.`);
      if (kind === "delete") {
        setDiscounts((prev) => prev.filter((d) => !ids.includes(d.id)));
      } else {
        const ns = kind === "activate" ? "ACTIVE" : "EXPIRED";
        setDiscounts((prev) => prev.map((d) => (ids.includes(d.id) ? { ...d, status: ns } : d)));
      }
      setSelectedIds([]);
      setSelected(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [actionData]);

  const handleDelete = () => submit({ intent: "delete", discountId: deleting.id, discountName: deleting.title }, { method: "post" });
  const handleDeactivate = () => submit({ intent: "deactivate", discountId: deactivating.id, discountName: deactivating.title }, { method: "post" });
  const handleActivate = (discount) => submit({ intent: "activate", discountId: discount.id, discountName: discount.title }, { method: "post" });
  const handleUpdate = (config) => submit({ intent: "update", discountId: config.discountId, config: JSON.stringify(config) }, { method: "post" });
  const isEmpty = discounts.length === 0;

  // ── Filter + sort ──────────────────────────────────────────────────────────
  const typeOptions = [...new Set(discounts.map((d) => d.config?.discountType).filter(Boolean))];
  const visible = discounts
    .filter((d) => {
      if (statusFilter !== "ALL" && d.status !== statusFilter) return false;
      if (typeFilter !== "ALL" && d.config?.discountType !== typeFilter) return false;
      if (query.trim()) {
        const q = query.trim().toLowerCase();
        const hay = `${d.title} ${getConfigSummary(d.config || {})} ${getTypeLabel(d.config?.discountType)}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    })
    .sort((a, b) => {
      switch (sortKey) {
        case "name_asc": return (a.title || "").localeCompare(b.title || "");
        case "name_desc": return (b.title || "").localeCompare(a.title || "");
        case "created_asc": return new Date(a.startsAt || 0) - new Date(b.startsAt || 0);
        case "status": return (a.status || "").localeCompare(b.status || "");
        case "created_desc":
        default: return new Date(b.startsAt || 0) - new Date(a.startsAt || 0);
      }
    });

  // ── Selection ──────────────────────────────────────────────────────────────
  const visibleIds = visible.map((d) => d.id);
  const allSelected = visibleIds.length > 0 && visibleIds.every((id) => selectedIds.includes(id));
  const toggleAll = () => setSelectedIds(allSelected ? selectedIds.filter((id) => !visibleIds.includes(id)) : [...new Set([...selectedIds, ...visibleIds])]);
  const toggleOne = (id) => setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  const handleBulk = (kind) => { if (selectedIds.length) submit({ intent: `bulk-${kind}`, discountIds: JSON.stringify(selectedIds) }, { method: "post" }); };

  const filtersActive = query.trim() || statusFilter !== "ALL" || typeFilter !== "ALL";

  return (
    <>
      <style>{`@keyframes spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } } * { box-sizing: border-box; }`}</style>

      {toast && (
        <div style={{ position: "fixed", top: 20, right: 20, zIndex: 100, padding: "12px 18px", background: toast.type === "success" ? C.successBg : C.errorBg, border: `0.5px solid ${toast.type === "success" ? C.greenBorder : C.errorBorder}`, borderRadius: 8, color: toast.type === "success" ? C.greenText : C.errorText, fontSize: 13, fontWeight: 500, boxShadow: "0 4px 16px rgba(0,0,0,0.1)" }}>
          {toast.message}
        </div>
      )}

      {deactivating && <DeactivateModal discount={deactivating} onConfirm={handleDeactivate} onCancel={() => setDeactivating(null)} isLoading={isLoading} />}
      {deleting && <DeleteModal discount={deleting} onConfirm={handleDelete} onCancel={() => setDeleting(null)} isLoading={isLoading} />}
      {editing && <EditWizard discount={editing} collections={collections} products={products} customerSegments={customerSegments} onClose={() => setEditing(null)} onSave={handleUpdate} isLoading={isLoading} actionData={actionData} />}

      <div style={{ minHeight: "calc(100vh - 80px)", background: C.bg, fontFamily: "-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif" }}>
        {/* Header */}
        <div style={{ padding: "20px 24px 16px", display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 12 }}>
          <div>
            <div style={{ fontSize: 20, fontWeight: 600, color: C.text }}>Discounts</div>
            <div style={{ fontSize: 13, color: C.muted, marginTop: 2 }}>
              {discounts.length} discount{discounts.length !== 1 ? "s" : ""} created
              {filtersActive && ` · ${visible.length} shown`}
            </div>
          </div>
          <Link to="/app/discounts/new" style={{ padding: "10px 18px", background: C.navy, color: "#fff", border: "none", borderRadius: 8, fontSize: 13, fontWeight: 500, cursor: "pointer", textDecoration: "none", display: "inline-flex", alignItems: "center", gap: 6 }}>+ New discount</Link>
        </div>

        {isEmpty ? (
          <div style={{ display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", padding: 80, textAlign: "center" }}>
            <div style={{ width: 56, height: 56, borderRadius: "50%", background: C.navyLight, border: `0.5px solid ${C.border}`, display: "flex", alignItems: "center", justifyContent: "center", marginBottom: 16 }}>
              <svg width="24" height="24" viewBox="0 0 24 24" fill="none"><path d="M7 7h.01M11 7h.01M7 11h.01M11 11h.01M3 5a2 2 0 012-2h8l6 6v10a2 2 0 01-2 2H5a2 2 0 01-2-2V5z" stroke={C.navy} strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>
            </div>
            <div style={{ fontSize: 15, fontWeight: 600, color: C.text, marginBottom: 6 }}>No discounts yet</div>
            <div style={{ fontSize: 13, color: C.muted, marginBottom: 20, lineHeight: 1.6 }}>Create your first discount to get started.</div>
            <Link to="/app/discounts/new" style={{ padding: "10px 22px", background: C.navy, color: "#fff", borderRadius: 8, fontSize: 13, fontWeight: 500, textDecoration: "none" }}>Create discount</Link>
          </div>
        ) : (
          <div style={{ margin: "0 24px 24px", background: C.surface, border: `0.5px solid ${C.border}`, borderRadius: 12, overflow: "hidden" }}>
            {/* Bulk bar OR toolbar */}
            {selectedIds.length > 0 ? (
              <div style={{ display: "flex", alignItems: "center", gap: 12, padding: "12px 20px", borderBottom: `0.5px solid ${C.border}`, background: C.navyLight }}>
                <span style={{ fontSize: 13, fontWeight: 600, color: C.navy }}>{selectedIds.length} selected</span>
                <div style={{ flex: 1 }} />
                <button onClick={() => handleBulk("activate")} disabled={isLoading} style={{ padding: "8px 14px", background: C.surface, color: C.greenText, border: `0.5px solid ${C.greenBorder}`, borderRadius: 8, fontSize: 13, fontWeight: 500, cursor: "pointer" }}>Activate</button>
                <button onClick={() => handleBulk("deactivate")} disabled={isLoading} style={{ padding: "8px 14px", background: C.surface, color: C.warningText, border: `0.5px solid ${C.warningBorder}`, borderRadius: 8, fontSize: 13, fontWeight: 500, cursor: "pointer" }}>Deactivate</button>
                <button onClick={() => handleBulk("delete")} disabled={isLoading} style={{ padding: "8px 14px", background: C.surface, color: C.errorText, border: `0.5px solid ${C.errorBorder}`, borderRadius: 8, fontSize: 13, fontWeight: 500, cursor: "pointer" }}>Delete</button>
                <button onClick={() => setSelectedIds([])} style={{ padding: "8px 12px", background: "none", color: C.muted, border: "none", fontSize: 13, cursor: "pointer" }}>Clear</button>
              </div>
            ) : (
              <ListToolbar
                query={query} setQuery={setQuery}
                statusFilter={statusFilter} setStatusFilter={setStatusFilter}
                typeFilter={typeFilter} setTypeFilter={setTypeFilter}
                sortKey={sortKey} setSortKey={setSortKey}
                typeOptions={typeOptions}
              />
            )}

            {visible.length === 0 ? (
              <div style={{ padding: 56, textAlign: "center", color: C.muted, fontSize: 13 }}>
                No discounts match your filters.
                <div style={{ marginTop: 12 }}>
                  <button onClick={() => { setQuery(""); setStatusFilter("ALL"); setTypeFilter("ALL"); }} style={{ padding: "8px 16px", background: C.surface, color: C.navy, border: `0.5px solid ${C.border}`, borderRadius: 8, fontSize: 13, cursor: "pointer" }}>Clear filters</button>
                </div>
              </div>
            ) : (
              <div style={{ maxHeight: "calc(100vh - 250px)", overflowY: "auto" }}>
                <DiscountsTable
                  rows={visible}
                  selectedIds={selectedIds}
                  toggleOne={toggleOne}
                  toggleAll={toggleAll}
                  allSelected={allSelected}
                  onRowClick={(d) => setSelected(selected?.id === d.id ? null : d)}
                  openId={selected?.id}
                />
              </div>
            )}
          </div>
        )}
      </div>

      {/* Detail drawer */}
      {selected && (
        <>
          <div onClick={() => setSelected(null)} style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.35)", zIndex: 45 }} />
          <div style={{ position: "fixed", top: 0, right: 0, bottom: 0, width: 560, maxWidth: "94vw", zIndex: 46, display: "flex", boxShadow: "-8px 0 30px rgba(0,0,0,0.15)" }}>
            <ViewPanel
              discount={selected}
              collections={collections}
              onEdit={() => setEditing(selected)}
              onDelete={() => setDeleting(selected)}
              onDeactivate={() => setDeactivating(selected)}
              onActivate={() => handleActivate(selected)}
              onClose={() => setSelected(null)}
            />
          </div>
        </>
      )}
    </>
  );
}