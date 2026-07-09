// ─────────────────────────────────────────────────────────────────────────────
// FlexDiscounts — Shopify Function  (index.js)
// All 12 discount types including Order Discount with Exclusions
//
// KEY FIX for order_discount:
//   • Collections / tags are NOT available in cart function schema.
//   • Instead, at discount-save time the admin action resolves all product GIDs
//     that belong to excluded collections and stores them in the metafield as
//     `excludedProductIds`.  The function just checks that set — no schema hack.
//   • Only ProductVariant lines are ever added to candidates (avoids InvalidOutput).
//   • Per-unit pence is always >= 1 before emitting a candidate.
// ─────────────────────────────────────────────────────────────────────────────

export function cartLinesDiscountsGenerateRun(input) {
  const config = JSON.parse(input.discount?.metafield?.value ?? "{}");
  if (config.active === false) return { operations: [] };   // ← stop if deactivated
  const { discountType = "fixed_price" } = config;

  console.log("Discount type:", discountType);
  console.log("Config:", JSON.stringify(config));

  const allLines = input.cart.lines;

  // ── Only ProductVariant lines are ever eligible for discounts ─────────────
  const variantLines = allLines.filter(
    (l) => l.merchandise?.__typename === "ProductVariant"
  );

  // ── Lines tagged by the merchant for discount eligibility ─────────────────
  const eligibleLines = variantLines.filter(
    (l) => l.merchandise?.product?.metafield?.value != null
  );

  console.log(
    `Lines total: ${allLines.length} | variant: ${variantLines.length} | eligible: ${eligibleLines.length}`
  );

  // gift_with_purchase and order_discount manage their own line filtering
  if (
    discountType !== "gift_with_purchase" &&
    discountType !== "order_discount" &&
    !eligibleLines.length
  ) {
    return { operations: [] };
  }

  // ── Expand eligible lines into per-unit entries ───────────────────────────
  let units = [];
  for (const line of eligibleLines) {
    const pricePence = Math.round(
      parseFloat(line.cost.amountPerQuantity.amount) * 100
    );
    for (let i = 0; i < line.quantity; i++) {
      units.push({ lineId: line.id, pricePence });
    }
  }

  // lineId → total discount pence accumulator
  const discountsByLinePence = {};
  function addDiscount(lineId, pence) {
    if (pence <= 0) return;
    discountsByLinePence[lineId] = (discountsByLinePence[lineId] || 0) + pence;
  }

  function applyGroup(group, groupTargetPence) {
    const groupTotalPence    = group.reduce((s, u) => s + u.pricePence, 0);
    const discountTotalPence = groupTotalPence - groupTargetPence;
    if (discountTotalPence <= 0) return;
    let allocated = 0;
    for (let i = 0; i < group.length; i++) {
      const unit  = group[i];
      const share =
        i === group.length - 1
          ? discountTotalPence - allocated
          : Math.round((unit.pricePence / groupTotalPence) * discountTotalPence);
      if (i < group.length - 1) allocated += share;
      addDiscount(unit.lineId, share);
    }
  }

  // ════════════════════════════════════════════════════════════════════════════
  // TYPE 1 – Fixed price per item
  // ════════════════════════════════════════════════════════════════════════════
  if (discountType === "fixed_price") {
    const targetPence = Math.round((config.fixedPrice || 0) * 100);
    for (const line of eligibleLines) {
      const originalPence = Math.round(
        parseFloat(line.cost.amountPerQuantity.amount) * 100
      );
      const discount = (originalPence - targetPence) * line.quantity;
      if (discount > 0) addDiscount(line.id, discount);
    }
  }

  // ════════════════════════════════════════════════════════════════════════════
  // TYPE 2 – Buy X for Y
  // ════════════════════════════════════════════════════════════════════════════
  else if (discountType === "buy_x_for_y") {
    const minQty      = config.buyXForY?.quantity ?? 1;
    const bundlePence = Math.round((config.buyXForY?.price || 0) * 100);
    if (units.length < minQty) return { operations: [] };
    while (units.length >= minQty) {
      applyGroup(units.splice(0, minQty), bundlePence);
    }
  }

  // ════════════════════════════════════════════════════════════════════════════
  // TYPE 3 – Percentage off
  // ════════════════════════════════════════════════════════════════════════════
  else if (discountType === "percentage") {
    const pct = (config.percentage || 0) / 100;
    for (const line of eligibleLines) {
      const pricePence = Math.round(parseFloat(line.cost.amountPerQuantity.amount) * 100);
      const discount   = Math.round(pricePence * pct) * line.quantity;
      if (discount > 0) addDiscount(line.id, discount);
    }
  }

  // ════════════════════════════════════════════════════════════════════════════
  // TYPE 4 – Fixed amount off per item
  // ════════════════════════════════════════════════════════════════════════════
  else if (discountType === "fixed_amount_off") {
    const amountOffPence = Math.round((config.amountOff || 0) * 100);
    for (const line of eligibleLines) {
      const pricePence      = Math.round(parseFloat(line.cost.amountPerQuantity.amount) * 100);
      const discountPerUnit = Math.min(amountOffPence, pricePence);
      const total           = discountPerUnit * line.quantity;
      if (total > 0) addDiscount(line.id, total);
    }
  }

  // ════════════════════════════════════════════════════════════════════════════
  // TYPE 5 – Buy X Get Y Free
  // ════════════════════════════════════════════════════════════════════════════
  else if (discountType === "buy_x_get_y") {
    const buyQty      = config.buyQty  || 1;
    const getQty      = config.getQty  || 1;
    const discountPct = (config.getDiscount || 100) / 100;
    const groupSize   = buyQty + getQty;
    units.sort((a, b) => b.pricePence - a.pricePence);
    while (units.length >= groupSize) {
      const group     = units.splice(0, groupSize);
      const freeItems = group.slice(buyQty);
      for (const item of freeItems) {
        const discount = Math.round(item.pricePence * discountPct);
        if (discount > 0) addDiscount(item.lineId, discount);
      }
    }
  }

  // ════════════════════════════════════════════════════════════════════════════
  // TYPE 6 – Volume / Tiered percentage
  // ════════════════════════════════════════════════════════════════════════════
  else if (discountType === "tiered_percentage") {
    const totalQty    = units.length;
    const tiers       = config.tiers || [];
    const matchedTier = [...tiers]
      .sort((a, b) => b.minQty - a.minQty)
      .find((t) => totalQty >= t.minQty);
    if (matchedTier) {
      const pct = matchedTier.percentage / 100;
      for (const line of eligibleLines) {
        const pricePence = Math.round(parseFloat(line.cost.amountPerQuantity.amount) * 100);
        const discount   = Math.round(pricePence * pct) * line.quantity;
        if (discount > 0) addDiscount(line.id, discount);
      }
    }
  }

  // ════════════════════════════════════════════════════════════════════════════
  // TYPE 7 – Spend X get percentage off
  // ════════════════════════════════════════════════════════════════════════════
  else if (discountType === "spend_x_get_discount") {
    const minSpendPence   = Math.round((config.minSpend || 0) * 100);
    const totalSpendPence = eligibleLines.reduce(
      (sum, line) =>
        sum + Math.round(parseFloat(line.cost.amountPerQuantity.amount) * 100) * line.quantity,
      0
    );
    if (totalSpendPence >= minSpendPence) {
      const pct = (config.percentage || 0) / 100;
      for (const line of eligibleLines) {
        const pricePence = Math.round(parseFloat(line.cost.amountPerQuantity.amount) * 100);
        const discount   = Math.round(pricePence * pct) * line.quantity;
        if (discount > 0) addDiscount(line.id, discount);
      }
    }
  }

  // ════════════════════════════════════════════════════════════════════════════
  // TYPE 8 – BOGO
  // ════════════════════════════════════════════════════════════════════════════
  else if (discountType === "bogo") {
    const buyQty      = config.buyQty || 1;
    const discountPct = (config.getDiscount || 100) / 100;
    const groupSize   = buyQty + 1;
    units.sort((a, b) => b.pricePence - a.pricePence);
    while (units.length >= groupSize) {
      const group    = units.splice(0, groupSize);
      const lastItem = group[group.length - 1];
      const discount = Math.round(lastItem.pricePence * discountPct);
      if (discount > 0) addDiscount(lastItem.lineId, discount);
    }
  }

  // ════════════════════════════════════════════════════════════════════════════
  // TYPE 9 – Tiered Buy X for Y
  // ════════════════════════════════════════════════════════════════════════════
  else if (discountType === "tiered_buy_x_for_y") {
    const tiers = [...(config.tiers || [])].sort(
      (a, b) => b.minProducts - a.minProducts
    );
    let remaining = [...units];
    for (const tier of tiers) {
      const tierPricePence = Math.round(tier.fixedPrice * 100);
      while (remaining.length >= tier.minProducts) {
        const group = remaining.splice(0, tier.minProducts);
        applyGroup(group, tierPricePence);
      }
    }
  }

  // ════════════════════════════════════════════════════════════════════════════
  // TYPE 10 – Gift with Purchase
  //
  // New fields supported:
  //   config.maxSpend         – upper spend limit (optional)
  //   config.giftFixedAmount  – fixed £ off the gift instead of a percentage
  //   config.giftProductId    – specific product GID to make free
  //   config.giftVariantId    – specific variant GID to make free
  //   config.giftQty          – how many units to make free
  //   config.giftDiscount     – percentage off gift (100 = free)
  //   config.repeating        – repeat gift per threshold hit
  // ════════════════════════════════════════════════════════════════════════════
  else if (discountType === "gift_with_purchase") {
    const minSpendPence   = Math.round((config.minSpend    || 0) * 100);
    const maxSpendPence   = config.maxSpend
      ? Math.round(config.maxSpend * 100)
      : Infinity;
    const giftProductId   = config.giftProductId  ?? null;
    const giftVariantId   = config.giftVariantId   ?? null;
    const giftQty         = parseInt(config.giftQty || 1);
    const giftDiscountPct = (config.giftDiscount || 100) / 100;
    // giftFixedAmount: fixed £ amount off the gift item (overrides percentage)
    const giftFixedPence  = config.giftFixedAmount
      ? Math.round(config.giftFixedAmount * 100)
      : null;
    const repeating       = config.repeating ?? false;

    // Spend is based on eligible (tagged) lines only — gift product excluded
    const totalSpendPence = eligibleLines.reduce(
      (sum, line) =>
        sum + Math.round(parseFloat(line.cost.amountPerQuantity.amount) * 100) * line.quantity,
      0
    );

    console.log(
      `Gift | spend: £${totalSpendPence / 100} | min: £${minSpendPence / 100} | max: ${maxSpendPence === Infinity ? "∞" : "£" + maxSpendPence / 100}`
    );

    if (totalSpendPence < minSpendPence || totalSpendPence > maxSpendPence) {
      console.log("Gift: spend threshold not met — no discount");
      return { operations: [] };
    }

    const timesQualified = repeating
      ? Math.floor(totalSpendPence / minSpendPence)
      : 1;
    const totalFreeItems = timesQualified * giftQty;

    console.log(`Gift | qualified: ${timesQualified}x | free items: ${totalFreeItems}`);

    // ── Specific gift product ────────────────────────────────────────────────
    if (giftProductId || giftVariantId) {
      // Search ALL variant lines so the gift doesn't need to be tagged
      const giftLines = variantLines.filter((line) => {
        const v = line.merchandise;
        if (giftVariantId && v.id === giftVariantId) return true;
        if (giftProductId && v?.product?.id === giftProductId) return true;
        return false;
      });

      console.log(`Gift: found ${giftLines.length} gift line(s) in cart`);

      if (giftLines.length === 0) {
        console.log("Gift: gift product not in cart — no discount");
        return { operations: [] };
      }

      let remaining = totalFreeItems;
      for (const line of giftLines) {
        if (remaining <= 0) break;
        const pricePence      = Math.round(parseFloat(line.cost.amountPerQuantity.amount) * 100);
        const unitsToDiscount = Math.min(line.quantity, remaining);
        remaining            -= unitsToDiscount;

        const discountPerUnit = giftFixedPence !== null
          ? Math.min(giftFixedPence, pricePence)
          : Math.round(pricePence * giftDiscountPct);

        const totalDiscount = discountPerUnit * unitsToDiscount;
        console.log(
          `Gift | line: ${line.id} | price: £${pricePence / 100} | disc/unit: £${discountPerUnit / 100} | units: ${unitsToDiscount}`
        );
        if (totalDiscount > 0) addDiscount(line.id, totalDiscount);
      }
    } else {
      // No specific product — cheapest eligible items become free
      const sortedUnits = [...units].sort((a, b) => a.pricePence - b.pricePence);
      const freeUnits   = sortedUnits.slice(0, totalFreeItems);
      for (const item of freeUnits) {
        const discount = giftFixedPence !== null
          ? Math.min(giftFixedPence, item.pricePence)
          : Math.round(item.pricePence * giftDiscountPct);
        if (discount > 0) addDiscount(item.lineId, discount);
      }
    }
  }

  // ════════════════════════════════════════════════════════════════════════════
  // TYPE 11 – Order Discount with Exclusions
  //
  // HOW EXCLUSIONS WORK (important architecture note):
  //   Shopify cart functions cannot query product.collections[] from the schema.
  //   So at discount-SAVE time (admin action), we call admin GraphQL to fetch
  //   all product IDs in each excluded collection, then store the full set as
  //   `excludedProductIds` in the metafield.
  //   Here we just do a Set lookup — fast, reliable, no schema issues.
  //
  // Config fields:
  //   orderDiscountKind     "percentage" | "fixed_amount"
  //   percentage            number   (used when kind = percentage)
  //   amountOff             number   (used when kind = fixed_amount, £)
  //   minSpend              number   (optional minimum cart total)
  //   excludedProductIds    string[] (pre-resolved by admin action — product GIDs)
  //   excludedTags          string[] (lowercase; checked against product.tags IF available)
  //
  // OUTPUT: uses productDiscountsAdd on each non-excluded line individually.
  //         This is the correct output for cart.lines.discounts.generate.run.
  // ════════════════════════════════════════════════════════════════════════════
  else if (discountType === "order_discount") {
    const orderDiscountKind  = config.orderDiscountKind || "percentage";
    const pct                = (config.percentage || 0) / 100;
    const fixedAmountPence   = Math.round((config.amountOff || 0) * 100);
    const minSpendPence      = Math.round((config.minSpend  || 0) * 100);

    // Pre-resolved product GID set (populated by admin action at save time)
    const excludedProductIds = new Set(config.excludedProductIds || []);

    // Tag exclusion: product.tags IS available in some function schemas.
    // We attempt it; if the field is absent the array will be empty → no harm.
    const excludedTagsSet = new Set(
      (config.excludedTags || []).map((t) => String(t).toLowerCase().trim())
    );

    // ── Minimum spend check (against ALL variant lines) ──────────────────────
    const cartTotalPence = variantLines.reduce(
      (sum, line) =>
        sum + Math.round(parseFloat(line.cost.amountPerQuantity.amount) * 100) * line.quantity,
      0
    );

    console.log(
      `OrderDiscount | kind: ${orderDiscountKind} | cartTotal: £${cartTotalPence / 100} | minSpend: £${minSpendPence / 100}`
    );

    if (cartTotalPence < minSpendPence) {
      console.log("OrderDiscount: minimum spend not met — no discount");
      return { operations: [] };
    }

    // ── Classify each variant line as discountable or excluded ───────────────
    const discountableLines    = [];
    let   discountableTotalPence = 0;

    for (const line of variantLines) {
      const product = line.merchandise?.product;

      // Exclusion by pre-resolved product ID
      const productId        = product?.id ?? "";
      const excludedByProdId = excludedProductIds.has(productId);

      // Exclusion by tag (best-effort; field may be empty if not in schema)
      const productTags   = (product?.tags || []).map((t) =>
        String(t).toLowerCase().trim()
      );
      const excludedByTag = productTags.some((t) => excludedTagsSet.has(t));

      if (excludedByProdId || excludedByTag) {
        console.log(
          `OrderDiscount | EXCLUDED | line: ${line.id} | byProductId: ${excludedByProdId} | byTag: ${excludedByTag}`
        );
        continue;
      }

      const pricePence = Math.round(
        parseFloat(line.cost.amountPerQuantity.amount) * 100
      );
      discountableTotalPence += pricePence * line.quantity;
      discountableLines.push({ line, pricePence });
    }

    console.log(
      `OrderDiscount | discountable: ${discountableLines.length} lines | £${discountableTotalPence / 100}`
    );

    if (!discountableLines.length || discountableTotalPence === 0) {
      console.log("OrderDiscount: no discountable lines");
      return { operations: [] };
    }

    // ── Apply discount ────────────────────────────────────────────────────────
    if (orderDiscountKind === "percentage") {
      for (const { line, pricePence } of discountableLines) {
        // discount is per-unit * quantity stored as total, then divided back
        const discountPerUnit = Math.round(pricePence * pct);
        if (discountPerUnit > 0) addDiscount(line.id, discountPerUnit * line.quantity);
      }
    } else {
      // fixed_amount: pro-rate the total across discountable lines by value share
      // Cap at the actual discountable value to avoid negative prices
      const totalDiscountPence = Math.min(fixedAmountPence, discountableTotalPence);
      let   allocated          = 0;

      discountableLines.forEach(({ line, pricePence }, index) => {
        const lineValuePence = pricePence * line.quantity;
        let   lineDiscount;

        if (index === discountableLines.length - 1) {
          lineDiscount = totalDiscountPence - allocated;
        } else {
          lineDiscount = Math.round(
            (lineValuePence / discountableTotalPence) * totalDiscountPence
          );
          allocated += lineDiscount;
        }

        // Clamp: can't discount more than line is worth
        lineDiscount = Math.min(lineDiscount, lineValuePence);

        if (lineDiscount > 0) {
          // Convert to per-unit for appliesToEachItem
          // Use floor so we never exceed line value; remainder is absorbed by
          // the last line's special-case handling above.
          const perUnit = Math.floor(lineDiscount / line.quantity);
          if (perUnit > 0) addDiscount(line.id, perUnit * line.quantity);
        }
      });
    }
  }

  // ── Build candidates ──────────────────────────────────────────────────────
  const entries = Object.entries(discountsByLinePence);
  console.log("Lines with discount:", entries.length);
  if (!entries.length) return { operations: [] };

  // For rounding correction on the last candidate
  let remainingPence = entries.reduce((s, [, d]) => s + d, 0);

  const getLabel = () => {
    switch (discountType) {
      case "fixed_price":          return `Fixed price £${config.fixedPrice}`;
      case "buy_x_for_y":         return `Buy ${config.buyXForY?.quantity} for £${config.buyXForY?.price}`;
      case "percentage":           return `${config.percentage}% off`;
      case "fixed_amount_off":    return `£${config.amountOff} off`;
      case "buy_x_get_y":         return `Buy ${config.buyQty} get ${config.getQty} free`;
      case "tiered_percentage":    return `Volume discount`;
      case "spend_x_get_discount": return `${config.percentage}% off when you spend £${config.minSpend}+`;
      case "bogo":                 return `Buy ${config.buyQty} get 1 at ${config.getDiscount}% off`;
      case "tiered_buy_x_for_y":  return `Bundle deal`;
      case "gift_with_purchase":   return `🎀 Free gift with your order!`;
      case "order_discount":
        return config.orderDiscountKind === "fixed_amount"
          ? `£${config.amountOff} off your order`
          : `${config.percentage}% off your order`;
      default: return "Discount";
    }
  };

  const candidates = entries.map(([lineId, totalDiscountPence], index) => {
    // Look up in ALL lines so gift lines (not in eligibleLines) are found
    const line = allLines.find((l) => l.id === lineId);
    if (!line) return null;

    // Guard: only ProductVariant lines are valid discount targets
    if (line.merchandise?.__typename !== "ProductVariant") return null;

    const qty = line.quantity;
    let perUnitPence;

    if (index === entries.length - 1) {
      perUnitPence = Math.round(remainingPence / qty);
    } else {
      perUnitPence    = Math.round(totalDiscountPence / qty);
      remainingPence -= perUnitPence * qty;
    }

    // Guard: Shopify rejects 0-amount candidates
    if (perUnitPence <= 0) return null;

    console.log(
      `Candidate | line: ${lineId} | qty: ${qty} | disc/unit: £${(perUnitPence / 100).toFixed(2)}`
    );

    return {
      message: getLabel(),
      targets: [{ cartLine: { id: lineId } }],
      value: {
        fixedAmount: {
          amount:            (perUnitPence / 100).toFixed(2),
          appliesToEachItem: true,
        },
      },
    };
  }).filter(Boolean);

  if (!candidates.length) return { operations: [] };

  return {
    operations: [
      {
        productDiscountsAdd: {
          selectionStrategy: "ALL",
          candidates,
        },
      },
    ],
  };
}

// ── Free Shipping ─────────────────────────────────────────────────────────
export function cartDeliveryOptionsDiscountsGenerateRun(input) {
  const config = JSON.parse(input.discount?.metafield?.value ?? "{}");
  if (config.active === false) return { operations: [] };
  if (config.discountType !== "free_shipping") return { operations: [] };

  const minSpendPence = Math.round((config.minSpend || 0) * 100);
  const totalPence    = input.cart.lines.reduce(
    (sum, line) =>
      sum +
      Math.round(parseFloat(line.cost.amountPerQuantity.amount) * 100) *
        line.quantity,
    0
  );

  if (totalPence < minSpendPence) return { operations: [] };

  const operations = (input.cart.deliveryGroups || []).flatMap((group) =>
    (group.deliveryOptions || []).map((option) => ({
      addDeliveryDiscount: {
        deliveryOptionHandle: option.handle,
        discount: {
          message: `Free shipping on orders over £${config.minSpend}`,
          value: { percentage: { value: "100" } },
        },
      },
    }))
  );

  return { operations };
}