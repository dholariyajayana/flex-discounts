# FlexDiscounts

FlexDiscounts is a Shopify app that lets merchants build automatic, checkout-applied discounts across 12 discount types — from simple fixed pricing to gift-with-purchase, tiered bundles, and order-level exclusions — all from one admin dashboard, without writing a single discount rule by hand.

Built with [React Router](https://reactrouter.com/), [Polaris](https://polaris.shopify.com/), [Prisma](https://www.prisma.io/), and [Shopify Functions](https://shopify.dev/docs/api/functions).

## What it does

FlexDiscounts ships a single Shopify Function (`extensions/fixed-price-products`) that powers automatic discounts on both cart line items and delivery (shipping) options. Merchants configure everything from the embedded admin UI — no code, no manual discount codes.

### Supported discount types

| Type | Description |
| --- | --- |
| Fixed price per item | Every eligible product costs exactly £X |
| Buy X for Y | A fixed bundle price for a set quantity |
| Percentage off | % off eligible items |
| Fixed amount off | £ off per eligible item |
| Buy X get Y free | Classic "buy N, get M free" |
| BOGO | Buy one, get one at a configurable % off |
| Volume / tiered percentage | % off scales with quantity in cart |
| Tiered Buy X for Y | Multiple bundle price tiers (e.g. buy 3 for £30, buy 5 for £45) |
| Spend X get % off | % off once the cart hits a spend threshold |
| Gift with purchase | Free (or discounted) gift item once a spend threshold is met, with optional repeat-per-threshold |
| Order discount with exclusions | % or £ off the whole order, with product/collection/tag exclusions |
| Free shipping | Free delivery once a spend threshold is met |

### App structure

- **Home (`/app`)** — overview of active discounts, product count, and function deployment status.
- **Setup (`/app/setup`)** — tag and collection tooling to mark which products are eligible for discounts.
- **Discounts (`/app/discounts`)** — list, edit, activate/deactivate, and delete existing discounts.
- **Create Discount (`/app/discounts/new`)** — guided flow to configure any of the 12 discount types, including customer eligibility (all customers, specific emails, or a customer segment), usage limits, and scheduling.
- **Activity Logs (`/app/activity`)** — audit trail of discount create/update/delete actions, stored via Prisma (`DiscountLog` model).

### How eligibility works

Discount configuration is stored as JSON on a metafield attached to each `DiscountAutomaticApp` node (namespace `fixed-price-discount`, key `config`). Product eligibility is controlled via a product metafield set through the Setup screen (tag/collection based), so merchants can scope discounts to specific product groups without touching code.

Because cart functions can't query collections directly, collection/tag exclusions for the "Order discount" type are resolved server-side at save time and stored as a pre-resolved list of product IDs in the same metafield — the function itself just does a fast set lookup at checkout.

## Local development

### Prerequisites

[Download and install the Shopify CLI](https://shopify.dev/docs/apps/tools/cli/getting-started) if you haven't already.

### Run the app

```shell
npm install
npm run dev
```

Press `p` to open the app URL. Once installed on a dev store, you can start testing discounts.

### Authenticating and querying data

```js
export async function loader({ request }) {
  const { admin } = await shopify.authenticate.admin(request);

  const response = await admin.graphql(`
    {
      products(first: 25) {
        nodes {
          title
          description
        }
      }
    }`);

  const {
    data: {
      products: { nodes },
    },
  } = await response.json();

  return nodes;
}
```

## Storage

Session and activity-log data are stored via [Prisma](https://www.prisma.io/), using SQLite by default (`prisma/schema.prisma`). SQLite works fine for a single-instance deployment; for multi-instance production hosting, swap in a hosted Postgres/MySQL provider by updating the datasource in `schema.prisma`.

## Deployment

```shell
npm run build
npm run deploy
```

See [Shopify's deployment guide](https://shopify.dev/docs/apps/launch/deployment) for hosting options (Google Cloud Run, Fly.io, Render, or manual deployment).

Remember to set `NODE_ENV=production` on your hosting provider.

## Notes on renaming

The visible app name (`shopify.app.toml`, `package.json`, dashboard header, and the extension's display name in the discount picker) has been updated to **FlexDiscounts**. The following internal identifiers were deliberately left unchanged, since altering them would risk breaking already-deployed discounts and stored configuration on live stores:

- Extension **handle** (`fixed-price-products`) and its UID
- Metafield **namespace** (`fixed-price-discount`) used to store each discount's config JSON
- The `fixed_price` discount-type key (it's just one of the 12 types, not the app name)

## Resources

- [Shopify Functions](https://shopify.dev/docs/api/functions)
- [Shopify App React Router docs](https://shopify.dev/docs/api/shopify-app-react-router)
- [Shopify CLI](https://shopify.dev/docs/apps/tools/cli)
- [App extensions](https://shopify.dev/docs/apps/app-extensions/list)