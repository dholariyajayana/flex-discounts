import { useState } from "react";
import {
  useLoaderData,
  useSubmit,
  useNavigation,
  useActionData,
  useNavigate,
} from "react-router";
import { authenticate } from "../shopify.server";

// ─── Loader ────────────────────────────────────────────────────────────────
export const loader = async ({ request }) => {
  const { admin } = await authenticate.admin(request);

  const [productRes, collectionRes] = await Promise.all([
    admin.graphql(`
      query {
        products(first: 50) {
          edges {
            node {
              id
              title
              tags
              variants(first: 1) {
                edges { node { price } }
              }
            }
          }
        }
      }
    `),
    admin.graphql(`
      query {
        collections(first: 50, query: "title:fixed-price*") {
          edges {
            node {
              id
              title
              productsCount { count }
            }
          }
        }
      }
    `),
  ]);

  const productData = await productRes.json();
  const collectionData = await collectionRes.json();

  const products = productData.data.products.edges.map((e) => ({
    id: e.node.id,
    title: e.node.title,
    tags: e.node.tags,
    price: e.node.variants.edges[0]?.node.price ?? "0",
  }));

  const collections = collectionData.data.collections.edges.map((e) => ({
    id: e.node.id,
    title: e.node.title,
    productsCount: e.node.productsCount?.count ?? 0,
  }));

  return { products, collections };
};

// ─── Action ────────────────────────────────────────────────────────────────
export const action = async ({ request }) => {
  const { admin } = await authenticate.admin(request);
  const formData = await request.formData();
  const intent = formData.get("intent");

  if (intent === "add_tag") {
    const productIds = JSON.parse(formData.get("productIds"));
    const tag = formData.get("tag");

    await Promise.all(
      productIds.map((productId) =>
        admin.graphql(
          `mutation AddTag($id: ID!, $tags: [String!]!) {
            tagsAdd(id: $id, tags: $tags) {
              node { id }
              userErrors { field message }
            }
          }`,
          { variables: { id: productId, tags: [tag] } }
        )
      )
    );

    await Promise.all(
      productIds.map((productId) =>
        admin.graphql(
          `mutation SetMetafield($input: ProductInput!) {
            productUpdate(input: $input) {
              product { id }
              userErrors { field message }
            }
          }`,
          {
            variables: {
              input: {
                id: productId,
                metafields: [
                  {
                    namespace: "fixed-price",
                    key: "config",
                    type: "json",
                    value: JSON.stringify({ eligible: true, tag }),
                  },
                ],
              },
            },
          }
        )
      )
    );

    return { success: true, intent: "add_tag", tag, count: productIds.length };
  }

  if (intent === "create_collection") {
    const tag = formData.get("tag");
    const title = formData.get("collectionTitle");

    const response = await admin.graphql(
      `mutation CreateCollection($input: CollectionInput!) {
        collectionCreate(input: $input) {
          collection { id title handle }
          userErrors { field message }
        }
      }`,
      {
        variables: {
          input: {
            title,
            ruleSet: {
              appliedDisjunctively: false,
              rules: [{ column: "TAG", relation: "EQUALS", condition: tag }],
            },
          },
        },
      }
    );

    const data = await response.json();
    const errors = data.data?.collectionCreate?.userErrors;
    const collection = data.data?.collectionCreate?.collection;
    if (errors?.length > 0) return { errors, intent: "create_collection" };
    return { success: true, intent: "create_collection", collection };
  }

  return { success: false };
};

// ─── Styles ────────────────────────────────────────────────────────────────
const COLOR = {
  green: "#008060",
  greenLight: "#e3f1ed",
  greenDark: "#004c3f",
  greenText: "#065f46",
  border: "#e1e3e5",
  borderFocus: "#008060",
  bg: "#f6f6f7",
  surface: "#ffffff",
  textPrimary: "#202223",
  textSecondary: "#6b7280",
  textMuted: "#9ca3af",
  successBg: "#d1fae5",
  successBorder: "#6ee7b7",
  successText: "#065f46",
  errorBg: "#fee2e2",
  errorBorder: "#fca5a5",
  errorText: "#991b1b",
  sidebarBg: "#fafafa",
  sidebarActive: "#008060",
  sidebarActiveBg: "#e3f1ed",
  tagBadgeBg: "#d1fae5",
  tagBadgeText: "#065f46",
};

// ─── Sub-components ────────────────────────────────────────────────────────

function SidebarStep({ number, label, sublabel, status, onClick }) {
  // status: "active" | "done" | "pending"
  const isActive = status === "active";
  const isDone = status === "done";

  return (
    <div
      onClick={onClick}
      style={{
        display: "flex",
        alignItems: "center",
        gap: 12,
        padding: "10px 16px",
        borderRadius: 6,
        cursor: "pointer",
        background: isActive ? COLOR.sidebarActiveBg : "transparent",
        marginBottom: 2,
        transition: "background 0.15s",
      }}
    >
      {/* Circle number */}
      <div
        style={{
          width: 28,
          height: 28,
          borderRadius: "50%",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          flexShrink: 0,
          fontSize: 13,
          fontWeight: 600,
          background: isDone
            ? COLOR.green
            : isActive
            ? COLOR.green
            : COLOR.border,
          color: isDone || isActive ? "#fff" : COLOR.textMuted,
          border: `2px solid ${
            isDone || isActive ? COLOR.green : COLOR.border
          }`,
          transition: "all 0.2s",
        }}
      >
        {isDone ? (
          <svg width="13" height="13" viewBox="0 0 13 13" fill="none">
            <path
              d="M2.5 6.5L5 9L10.5 4"
              stroke="white"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        ) : (
          number
        )}
      </div>
      <div>
        <div
          style={{
            fontSize: 13,
            fontWeight: isActive ? 600 : 500,
            color: isActive
              ? COLOR.sidebarActive
              : isDone
              ? COLOR.textPrimary
              : COLOR.textSecondary,
          }}
        >
          {label}
        </div>
        <div style={{ fontSize: 11, color: COLOR.textMuted, marginTop: 1 }}>
          {sublabel}
        </div>
      </div>
    </div>
  );
}

function Alert({ type, children }) {
  const isSuccess = type === "success";
  return (
    <div
      style={{
        display: "flex",
        alignItems: "flex-start",
        gap: 10,
        padding: "12px 14px",
        borderRadius: 8,
        border: `1px solid ${isSuccess ? COLOR.successBorder : COLOR.errorBorder}`,
        background: isSuccess ? COLOR.successBg : COLOR.errorBg,
        marginBottom: 16,
        fontSize: 13,
        color: isSuccess ? COLOR.successText : COLOR.errorText,
      }}
    >
      {isSuccess ? (
        <svg
          width="16"
          height="16"
          viewBox="0 0 16 16"
          fill="none"
          style={{ flexShrink: 0, marginTop: 1 }}
        >
          <circle cx="8" cy="8" r="7" fill="#34d399" />
          <path
            d="M5 8L7 10L11 6"
            stroke="white"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      ) : (
        <svg
          width="16"
          height="16"
          viewBox="0 0 16 16"
          fill="none"
          style={{ flexShrink: 0, marginTop: 1 }}
        >
          <circle cx="8" cy="8" r="7" fill="#f87171" />
          <path
            d="M6 6L10 10M10 6L6 10"
            stroke="white"
            strokeWidth="1.5"
            strokeLinecap="round"
          />
        </svg>
      )}
      <div>{children}</div>
    </div>
  );
}

function Card({ children, style = {} }) {
  return (
    <div
      style={{
        background: COLOR.surface,
        border: `1px solid ${COLOR.border}`,
        borderRadius: 8,
        padding: "24px 28px",
        marginBottom: 16,
        ...style,
      }}
    >
      {children}
    </div>
  );
}

function Label({ children, htmlFor }) {
  return (
    <label
      htmlFor={htmlFor}
      style={{
        display: "block",
        fontSize: 13,
        fontWeight: 500,
        color: COLOR.textPrimary,
        marginBottom: 6,
      }}
    >
      {children}
    </label>
  );
}

function Input({ id, value, onChange, placeholder, readOnly, style = {} }) {
  return (
    <input
      id={id}
      type="text"
      value={value}
      onChange={onChange}
      placeholder={placeholder}
      readOnly={readOnly}
      style={{
        width: "100%",
        padding: "9px 12px",
        border: `1px solid ${COLOR.border}`,
        borderRadius: 6,
        fontSize: 14,
        color: readOnly ? COLOR.textSecondary : COLOR.textPrimary,
        background: readOnly ? COLOR.bg : COLOR.surface,
        boxSizing: "border-box",
        outline: "none",
        transition: "border-color 0.15s, box-shadow 0.15s",
        ...style,
      }}
      onFocus={(e) => {
        if (!readOnly) {
          e.target.style.borderColor = COLOR.borderFocus;
          e.target.style.boxShadow = `0 0 0 3px rgba(0,128,96,0.12)`;
        }
      }}
      onBlur={(e) => {
        e.target.style.borderColor = COLOR.border;
        e.target.style.boxShadow = "none";
      }}
    />
  );
}

function PrimaryButton({ onClick, disabled, loading, children, fullWidth }) {
  return (
    <button
      onClick={onClick}
      disabled={disabled || loading}
      style={{
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        gap: 6,
        padding: "10px 20px",
        background: disabled || loading ? "#b5d4c8" : COLOR.green,
        color: "#fff",
        border: "none",
        borderRadius: 6,
        fontSize: 14,
        fontWeight: 500,
        cursor: disabled || loading ? "not-allowed" : "pointer",
        width: fullWidth ? "100%" : "auto",
        transition: "background 0.15s, transform 0.1s",
      }}
      onMouseEnter={(e) => {
        if (!disabled && !loading) e.currentTarget.style.background = COLOR.greenDark;
      }}
      onMouseLeave={(e) => {
        if (!disabled && !loading) e.currentTarget.style.background = COLOR.green;
      }}
      onMouseDown={(e) => { if (!disabled && !loading) e.currentTarget.style.transform = "scale(0.98)"; }}
      onMouseUp={(e) => { e.currentTarget.style.transform = "scale(1)"; }}
    >
      {loading && (
        <svg
          width="14"
          height="14"
          viewBox="0 0 14 14"
          fill="none"
          style={{ animation: "spin 0.8s linear infinite" }}
        >
          <circle cx="7" cy="7" r="5.5" stroke="rgba(255,255,255,0.4)" strokeWidth="2" />
          <path d="M7 1.5A5.5 5.5 0 0 1 12.5 7" stroke="white" strokeWidth="2" strokeLinecap="round" />
        </svg>
      )}
      {children}
    </button>
  );
}

function NextButton({ onClick, children }) {
  return (
    <button
      onClick={onClick}
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        gap: 6,
        width: "100%",
        padding: "13px 20px",
        background: COLOR.green,
        color: "#fff",
        border: "none",
        borderRadius: 8,
        fontSize: 14,
        fontWeight: 500,
        cursor: "pointer",
        marginTop: 8,
        transition: "background 0.15s",
      }}
      onMouseEnter={(e) => { e.currentTarget.style.background = COLOR.greenDark; }}
      onMouseLeave={(e) => { e.currentTarget.style.background = COLOR.green; }}
    >
      {children}
      <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
        <path d="M6 3L11 8L6 13" stroke="white" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </button>
  );
}

// ─── Step 1: Tag Products ──────────────────────────────────────────────────
function StepTagProducts({ products, tag, setTag, submit, isLoading, actionData, onNext }) {
  const [selectedIds, setSelectedIds] = useState([]);
  const [search, setSearch] = useState("");
  const [showTagged, setShowTagged] = useState(false);

  const tagAdded = actionData?.success && actionData?.intent === "add_tag";

  const toggleProduct = (id) => {
    setSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((i) => i !== id) : [...prev, id]
    );
  };

  const toggleAll = (checked) => {
    if (checked) setSelectedIds(filtered.map((p) => p.id));
    else setSelectedIds([]);
  };

  const handleAddTag = () => {
    if (selectedIds.length === 0) return;
    submit(
      { intent: "add_tag", productIds: JSON.stringify(selectedIds), tag },
      { method: "post" }
    );
  };

  const filtered = products.filter((p) => {
    const matchSearch = p.title.toLowerCase().includes(search.toLowerCase());
    const matchFilter = !showTagged || p.tags.includes(tag);
    return matchSearch && matchFilter;
  });

  const allSelected = filtered.length > 0 && filtered.every((p) => selectedIds.includes(p.id));
  const someSelected = filtered.some((p) => selectedIds.includes(p.id));

  return (
    <>
      {tagAdded && (
        <Alert type="success">
          Tag <strong>"{actionData.tag}"</strong> successfully added to{" "}
          <strong>{actionData.count}</strong> product
          {actionData.count !== 1 ? "s" : ""}.
        </Alert>
      )}
      {actionData?.errors && (
        <Alert type="error">
          {actionData.errors.map((e) => e.message).join(", ")}
        </Alert>
      )}

      <Card>
        <div style={{ marginBottom: 20 }}>
          <h2 style={{ fontSize: 16, fontWeight: 600, color: COLOR.textPrimary, margin: "0 0 4px" }}>
            Tag products
          </h2>
          <p style={{ fontSize: 13, color: COLOR.textSecondary, margin: 0 }}>
            Select products and apply a tag. Tagged products will be automatically
            included in your collection.
          </p>
        </div>

        <Label htmlFor="tagName">Tag name</Label>
        <div style={{ display: "flex", gap: 10, alignItems: "center", marginBottom: 20 }}>
          <div style={{ flex: 1 }}>
            <Input
              id="tagName"
              value={tag}
              onChange={(e) => setTag(e.target.value)}
              placeholder="e.g. fixed-price-group"
            />
          </div>
          <div
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 5,
              background: COLOR.tagBadgeBg,
              color: COLOR.tagBadgeText,
              padding: "6px 12px",
              borderRadius: 20,
              fontSize: 12,
              fontWeight: 500,
              whiteSpace: "nowrap",
              border: `1px solid ${COLOR.successBorder}`,
            }}
          >
            <svg width="10" height="10" viewBox="0 0 10 10" fill="none">
              <path d="M1 6L4 9L9 2" stroke={COLOR.tagBadgeText} strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            {tag || "—"}
          </div>
        </div>

        {/* Search + filter row */}
        <div style={{ display: "flex", gap: 8, marginBottom: 10 }}>
          <div style={{ position: "relative", flex: 1 }}>
            <svg
              width="14"
              height="14"
              viewBox="0 0 14 14"
              fill="none"
              style={{ position: "absolute", left: 10, top: "50%", transform: "translateY(-50%)", pointerEvents: "none" }}
            >
              <circle cx="6" cy="6" r="4.5" stroke={COLOR.textMuted} strokeWidth="1.2" />
              <path d="M9.5 9.5L12 12" stroke={COLOR.textMuted} strokeWidth="1.2" strokeLinecap="round" />
            </svg>
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search products…"
              style={{
                width: "100%",
                padding: "8px 12px 8px 32px",
                border: `1px solid ${COLOR.border}`,
                borderRadius: 6,
                fontSize: 13,
                color: COLOR.textPrimary,
                background: COLOR.bg,
                boxSizing: "border-box",
                outline: "none",
              }}
            />
          </div>
          <button
            onClick={() => setShowTagged(!showTagged)}
            style={{
              padding: "8px 14px",
              fontSize: 12,
              fontWeight: 500,
              border: `1px solid ${showTagged ? COLOR.green : COLOR.border}`,
              borderRadius: 6,
              background: showTagged ? COLOR.greenLight : COLOR.surface,
              color: showTagged ? COLOR.greenText : COLOR.textSecondary,
              cursor: "pointer",
              whiteSpace: "nowrap",
              transition: "all 0.15s",
            }}
          >
            {showTagged ? "All products" : "Tagged only"}
          </button>
        </div>

        {/* Count */}
        <div style={{ fontSize: 12, color: COLOR.textMuted, marginBottom: 8 }}>
          {filtered.length} product{filtered.length !== 1 ? "s" : ""}
          {selectedIds.length > 0 && (
            <span style={{ color: COLOR.green, fontWeight: 500 }}>
              {" "}· {selectedIds.length} selected
            </span>
          )}
        </div>

        {/* Product list */}
        <div
          style={{
            border: `1px solid ${COLOR.border}`,
            borderRadius: 8,
            overflow: "hidden",
            marginBottom: 16,
          }}
        >
          {/* Select all header */}
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 10,
              padding: "9px 14px",
              background: COLOR.bg,
              borderBottom: `1px solid ${COLOR.border}`,
            }}
          >
            <input
              type="checkbox"
              checked={allSelected}
              ref={(el) => { if (el) el.indeterminate = someSelected && !allSelected; }}
              onChange={(e) => toggleAll(e.target.checked)}
              style={{ width: 15, height: 15, accentColor: COLOR.green, cursor: "pointer" }}
            />
            <span style={{ fontSize: 12, color: COLOR.textSecondary, fontWeight: 500 }}>
              Select all visible
            </span>
          </div>

          <div style={{ maxHeight: 280, overflowY: "auto" }}>
            {filtered.length === 0 ? (
              <div style={{ padding: "24px", textAlign: "center", color: COLOR.textMuted, fontSize: 13 }}>
                No products found
              </div>
            ) : (
              filtered.map((product, i) => {
                const isSelected = selectedIds.includes(product.id);
                const isTagged = product.tags.includes(tag);
                return (
                  <div
                    key={product.id}
                    onClick={() => toggleProduct(product.id)}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 10,
                      padding: "10px 14px",
                      borderBottom: i < filtered.length - 1 ? `1px solid ${COLOR.border}` : "none",
                      background: isSelected ? "#f0faf6" : COLOR.surface,
                      cursor: "pointer",
                      transition: "background 0.1s",
                    }}
                    onMouseEnter={(e) => { if (!isSelected) e.currentTarget.style.background = COLOR.bg; }}
                    onMouseLeave={(e) => { e.currentTarget.style.background = isSelected ? "#f0faf6" : COLOR.surface; }}
                  >
                    <input
                      type="checkbox"
                      checked={isSelected}
                      onChange={() => toggleProduct(product.id)}
                      onClick={(e) => e.stopPropagation()}
                      style={{ width: 15, height: 15, accentColor: COLOR.green, cursor: "pointer", flexShrink: 0 }}
                    />
                    <span style={{ flex: 1, fontSize: 13, color: COLOR.textPrimary }}>
                      {product.title}
                    </span>
                    <span style={{ fontSize: 13, color: COLOR.textSecondary, fontVariantNumeric: "tabular-nums" }}>
                      ${parseFloat(product.price).toLocaleString("en-US", { minimumFractionDigits: 2 })}
                    </span>
                    {isTagged && (
                      <span
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 4,
                          fontSize: 11,
                          fontWeight: 500,
                          background: COLOR.tagBadgeBg,
                          color: COLOR.tagBadgeText,
                          padding: "2px 8px",
                          borderRadius: 20,
                          border: `1px solid ${COLOR.successBorder}`,
                          marginLeft: 4,
                        }}
                      >
                        <svg width="8" height="8" viewBox="0 0 8 8" fill="none">
                          <path d="M1.5 4L3 5.5L6.5 2" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" />
                        </svg>
                        tagged
                      </span>
                    )}
                  </div>
                );
              })
            )}
          </div>
        </div>

        <PrimaryButton
          onClick={handleAddTag}
          disabled={selectedIds.length === 0 || !tag}
          loading={isLoading}
        >
          {isLoading
            ? "Adding tag…"
            : selectedIds.length > 0
            ? `Add tag to ${selectedIds.length} product${selectedIds.length !== 1 ? "s" : ""}`
            : `Add tag "${tag}" to selected`}
        </PrimaryButton>
      </Card>

      <NextButton onClick={onNext}>Next: Create collection</NextButton>
    </>
  );
}

// ─── Step 2: Create Collection ─────────────────────────────────────────────
function StepCreateCollection({ collections, tag, submit, isLoading, actionData, onNext }) {
  const [collectionTitle, setCollectionTitle] = useState("Fixed Price Products");

  const collectionCreated = actionData?.success && actionData?.intent === "create_collection";

  const handleCreate = () => {
    if (!tag || !collectionTitle) return;
    submit(
      { intent: "create_collection", tag, collectionTitle },
      { method: "post" }
    );
  };

  return (
    <>
      {collectionCreated && (
        <Alert type="success">
          Collection <strong>"{actionData.collection?.title}"</strong> created
          successfully.
          <div style={{ fontSize: 11, marginTop: 4, opacity: 0.7 }}>
            ID: {actionData.collection?.id}
          </div>
        </Alert>
      )}
      {actionData?.errors && (
        <Alert type="error">
          {actionData.errors.map((e) => e.message).join(", ")}
        </Alert>
      )}

      {/* Existing collections */}
      {collections.length > 0 && (
        <Card>
          <h3 style={{ fontSize: 14, fontWeight: 600, color: COLOR.textPrimary, margin: "0 0 12px" }}>
            Existing fixed-price collections
          </h3>
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            {collections.map((col) => (
              <div
                key={col.id}
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  padding: "10px 14px",
                  background: COLOR.bg,
                  borderRadius: 6,
                  border: `1px solid ${COLOR.border}`,
                }}
              >
                <div>
                  <div style={{ fontSize: 13, fontWeight: 500, color: COLOR.textPrimary }}>
                    {col.title}
                  </div>
                  <div style={{ fontSize: 12, color: COLOR.textSecondary, marginTop: 2 }}>
                    {col.productsCount} products
                  </div>
                </div>
                <span style={{ fontSize: 11, color: COLOR.textMuted, fontFamily: "monospace" }}>
                  #{col.id.split("/").pop()}
                </span>
              </div>
            ))}
          </div>
        </Card>
      )}

      <Card>
        <div style={{ marginBottom: 20 }}>
          <h2 style={{ fontSize: 16, fontWeight: 600, color: COLOR.textPrimary, margin: "0 0 4px" }}>
            Create smart collection
          </h2>
          <p style={{ fontSize: 13, color: COLOR.textSecondary, margin: 0 }}>
            This collection will automatically include all products tagged with{" "}
            <span
              style={{
                fontFamily: "monospace",
                background: COLOR.tagBadgeBg,
                color: COLOR.tagBadgeText,
                padding: "1px 6px",
                borderRadius: 4,
                fontSize: 12,
              }}
            >
              {tag}
            </span>
            .
          </p>
        </div>

        <Label htmlFor="collectionTitle">Collection title</Label>
        <div style={{ marginBottom: 16 }}>
          <Input
            id="collectionTitle"
            value={collectionTitle}
            onChange={(e) => setCollectionTitle(e.target.value)}
            placeholder="e.g. Fixed Price Products"
          />
        </div>

        <Label>Tag rule (auto-filled)</Label>
        <div style={{ marginBottom: 20 }}>
          <Input
            value={`Products tagged: ${tag}`}
            readOnly
          />
        </div>

        <PrimaryButton
          onClick={handleCreate}
          disabled={!tag || !collectionTitle}
          loading={isLoading}
        >
          {isLoading ? "Creating collection…" : "Create collection"}
        </PrimaryButton>
      </Card>

      <NextButton onClick={onNext}>Next: Create discount</NextButton>
    </>
  );
}

// ─── Step 3: Create Discount ───────────────────────────────────────────────
function StepCreateDiscount() {
  const navigate = useNavigate();

  const options = [
    { key: "buy_x_for_y",          icon: "🏷️", title: "Buy X for Y",          description: "Fixed total price for a set number of items.",          badge: "Popular",     bc: ["#d1fae5","#065f46","#6ee7b7"] },
    { key: "fixed_price",           icon: "⚓",  title: "Fixed price per item",  description: "Every eligible item always costs exactly £X.",          badge: "Simple",      bc: ["#eff6ff","#1e40af","#bfdbfe"] },
    { key: "percentage",            icon: "💯", title: "Percentage off",         description: "Apply X% off to all eligible products.",                badge: "Common",      bc: ["#fef9c3","#854d0e","#fde047"] },
    { key: "fixed_amount_off",      icon: "💷", title: "Fixed amount off",       description: "Take £X off each eligible item.",                       badge: "",            bc: [] },
    { key: "buy_x_get_y",           icon: "🎁", title: "Buy X get Y free",       description: "Buy X items, get Y items free or discounted.",          badge: "BXGY",        bc: ["#fae8ff","#7e22ce","#d8b4fe"] },
    { key: "bogo",                  icon: "2️⃣", title: "BOGO",                   description: "Buy one get one free or at a percentage off.",          badge: "BOGO",        bc: ["#fae8ff","#7e22ce","#d8b4fe"] },
    { key: "tiered_percentage",     icon: "📊", title: "Volume / Tiered",        description: "Buy more, save more — tiered % off.",                   badge: "Tiered",      bc: ["#fff7ed","#9a3412","#fed7aa"] },
    { key: "spend_x_get_discount",  icon: "🛒", title: "Spend X get % off",      description: "Spend £X or more to unlock a percentage discount.",     badge: "",            bc: [] },
    { key: "free_shipping",         icon: "🚚", title: "Free shipping",           description: "Free shipping when cart total exceeds £X.",             badge: "",            bc: [] },
    { key: "tiered_buy_x_for_y",   icon: "🎯", title: "Tiered Buy X for Y",     description: "Multiple bundle tiers — buy 3 for £30, buy 5 for £45.", badge: "Advanced",    bc: ["#eff6ff","#1e40af","#bfdbfe"] },
    { key: "gift_with_purchase",    icon: "🎀", title: "Gift with Purchase",      description: "Spend £X or more and receive a free item.",             badge: "Gift",        bc: ["#fdf4ff","#7e22ce","#e9d5ff"] },
    { key: "order_discount",        icon: "🧾", title: "Order Discount",          description: "% or £ off whole order. Exclude collections or tags.",  badge: "New",         bc: ["#fef9c3","#854d0e","#fde047"] },
  ];

  const handleSelect = (key) => {
    navigate(`/app/discounts/new?type=${key}`);
  };

  return (
    <Card>
      <div style={{ marginBottom: 20 }}>
        <h2 style={{ fontSize: 16, fontWeight: 600, color: COLOR.textPrimary, margin: "0 0 4px" }}>
          Create discount
        </h2>
        <p style={{ fontSize: 13, color: COLOR.textSecondary, margin: 0 }}>
          Select the type of discount you want to create for your fixed-price collection.
        </p>
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: 10 }}>
        {options.map((opt) => (
          <div
            key={opt.key}
            onClick={() => handleSelect(opt.key)}
            role="button"
            tabIndex={0}
            onKeyDown={(e) => e.key === "Enter" && handleSelect(opt.key)}
            style={{
              background: COLOR.surface,
              border: `1px solid ${COLOR.border}`,
              borderRadius: 10,
              padding: "14px 14px 12px",
              cursor: "pointer",
              display: "flex",
              flexDirection: "column",
              gap: 6,
              transition: "border-color 0.15s, box-shadow 0.15s",
            }}
            onMouseEnter={(e) => {
              e.currentTarget.style.borderColor = COLOR.green;
              e.currentTarget.style.boxShadow = `0 0 0 3px rgba(0,128,96,0.08)`;
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.borderColor = COLOR.border;
              e.currentTarget.style.boxShadow = "none";
            }}
          >
            {/* Top row: icon + arrow */}
            <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between" }}>
              <span style={{ fontSize: 22, lineHeight: 1 }}>{opt.icon}</span>
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none" style={{ marginTop: 2, flexShrink: 0 }}>
                <path d="M6 3L11 8L6 13" stroke={COLOR.textMuted} strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </div>

            {/* Title + badge */}
            <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 5 }}>
              <span style={{ fontSize: 13, fontWeight: 600, color: COLOR.textPrimary, lineHeight: 1.3 }}>
                {opt.title}
              </span>
              {opt.badge && (
                <span style={{
                  fontSize: 9, fontWeight: 600, textTransform: "uppercase",
                  letterSpacing: "0.05em", padding: "2px 7px", borderRadius: 20,
                  background: opt.bc[0] || COLOR.bg,
                  color: opt.bc[1] || COLOR.textSecondary,
                  border: `0.5px solid ${opt.bc[2] || COLOR.border}`,
                  whiteSpace: "nowrap",
                }}>
                  {opt.badge}
                </span>
              )}
            </div>

            {/* Description */}
            <p style={{ fontSize: 11, color: COLOR.textSecondary, margin: 0, lineHeight: 1.45 }}>
              {opt.description}
            </p>
          </div>
        ))}
      </div>
    </Card>
  );
}

// ─── Main Page ─────────────────────────────────────────────────────────────
export default function SetupPage() {
  const { products, collections } = useLoaderData();
  const actionData = useActionData();
  const submit = useSubmit();
  const navigation = useNavigation();

  const [tag, setTag] = useState("fixed-price-group");
  const [activeStep, setActiveStep] = useState(1);

  const isLoading = navigation.state === "submitting";

  const tagAdded = actionData?.success && actionData?.intent === "add_tag";
  const collectionCreated = actionData?.success && actionData?.intent === "create_collection";

  const stepStatus = (n) => {
    if (n === 1 && tagAdded) return "done";
    if (n === 2 && collectionCreated) return "done";
    if (n === activeStep) return "active";
    return "pending";
  };

  const STEPS = [
    { number: 1, label: "Tag products", sublabel: "Select and tag products" },
    { number: 2, label: "Create collection", sublabel: "Smart collection by tag" },
    { number: 3, label: "Create discount", sublabel: "Choose discount type" },
  ];

  return (
    <>
      <style>{`
        @keyframes spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
        * { box-sizing: border-box; }
      `}</style>

      <div
        style={{
          display: "flex",
          minHeight: "100vh",
          background: COLOR.bg,
          fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif",
        }}
      >
        {/* ── Sidebar ── */}
        <div
          style={{
            width: 240,
            flexShrink: 0,
            background: COLOR.surface,
            borderRight: `1px solid ${COLOR.border}`,
            padding: "24px 12px",
          }}
        >
          <div style={{ padding: "0 4px 16px", borderBottom: `1px solid ${COLOR.border}`, marginBottom: 16 }}>
            <div style={{ fontSize: 11, fontWeight: 600, color: COLOR.textMuted, textTransform: "uppercase", letterSpacing: "0.08em", marginBottom: 4 }}>
              Create discount
            </div>
          </div>

          {STEPS.map((step) => (
            <SidebarStep
              key={step.number}
              number={step.number}
              label={step.label}
              sublabel={step.sublabel}
              status={stepStatus(step.number)}
              onClick={() => setActiveStep(step.number)}
            />
          ))}

          {/* Progress bar */}
          <div style={{ marginTop: 24, padding: "0 4px" }}>
            <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 6 }}>
              <span style={{ fontSize: 11, color: COLOR.textMuted }}>Progress</span>
              <span style={{ fontSize: 11, color: COLOR.textMuted, fontWeight: 500 }}>
                Step {activeStep} of 3
              </span>
            </div>
            <div style={{ height: 4, background: COLOR.border, borderRadius: 2, overflow: "hidden" }}>
              <div
                style={{
                  height: "100%",
                  width: `${(activeStep / 3) * 100}%`,
                  background: COLOR.green,
                  borderRadius: 2,
                  transition: "width 0.3s ease",
                }}
              />
            </div>
          </div>
        </div>

        {/* ── Main content ── */}
        <div style={{ flex: 1, padding: "32px 40px", maxWidth: 720 }}>
          {/* Page header */}
          <div style={{ marginBottom: 28 }}>
            <h1 style={{ fontSize: 20, fontWeight: 600, color: COLOR.textPrimary, margin: "0 0 4px" }}>
              Setup FlexDiscounts
            </h1>
            <p style={{ fontSize: 13, color: COLOR.textSecondary, margin: 0 }}>
              Follow the steps to tag products, create a collection, and set up your discount.
            </p>
          </div>

          {activeStep === 1 && (
            <StepTagProducts
              products={products}
              tag={tag}
              setTag={setTag}
              submit={submit}
              isLoading={isLoading}
              actionData={actionData}
              onNext={() => setActiveStep(2)}
            />
          )}

          {activeStep === 2 && (
            <StepCreateCollection
              collections={collections}
              tag={tag}
              submit={submit}
              isLoading={isLoading}
              actionData={actionData}
              onNext={() => setActiveStep(3)}
            />
          )}

          {activeStep === 3 && <StepCreateDiscount />}
        </div>
      </div>
    </>
  );
}