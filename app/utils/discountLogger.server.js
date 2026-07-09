// app/utils/discountLogger.server.js
// ─── Call this from any action that creates/updates/deletes a discount ──────

import db from "../db.server";

/**
 * @param {string} shop        - myshopify domain, e.g. "test-comfort.myshopify.com"
 * @param {string} discountId  - numeric part of the GID, e.g. "1416076951765"
 * @param {string} discountName - human readable title, e.g. "Buy 2 for £3"
 * @param {"created"|"updated"|"deleted"} action
 */
export async function logDiscountAction(shop, discountId, discountName, action) {
  try {
    await db.discountLog.create({
      data: { shop, discountId, discountName, action },
    });
  } catch (err) {
    // Never let logging crash the main action
    console.error("[DiscountLogger]", err);
  }
}