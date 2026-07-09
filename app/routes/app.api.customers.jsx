// app/routes/app.api.customers.jsx
// Resource route for the customer typeahead.
// URL: /app/api/customers?query=<term>
// Returns { customers: [{ id, name, email }] }.
// If the app lacks the read_customers scope, it returns an empty list with
// scopeMissing:true so the UI can fall back to manual email entry.

import { authenticate } from "../shopify.server";

export const loader = async ({ request }) => {
  const { admin } = await authenticate.admin(request);

  const url = new URL(request.url);
  const term = (url.searchParams.get("query") || "").trim();

  if (!term) return Response.json({ customers: [] });

  try {
    const res = await admin.graphql(
      `query SearchCustomers($q: String!) {
        customers(first: 10, query: $q) {
          edges { node { id displayName email } }
        }
      }`,
      // Shopify customer search syntax: a bare term matches name + email.
      { variables: { q: term } }
    );

    const data = await res.json();

    // If the scope is missing, Shopify returns a top-level error here.
    if (data.errors?.length) {
      return Response.json({ customers: [], scopeMissing: true });
    }

    const customers = (data.data?.customers?.edges || [])
      .map((e) => ({
        id: e.node.id,
        name: e.node.displayName,
        email: e.node.email,
      }))
      .filter((c) => c.email);

    return Response.json({ customers });
  } catch {
    // Network / permission error — degrade gracefully to manual entry.
    return Response.json({ customers: [], scopeMissing: true });
  }
};

// No UI for this route.
export default function ApiCustomers() {
  return null;
}