-- CreateTable
CREATE TABLE "DiscountLog" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "shop" TEXT NOT NULL,
    "discountId" TEXT NOT NULL,
    "discountName" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateIndex
CREATE INDEX "DiscountLog_shop_createdAt_idx" ON "DiscountLog"("shop", "createdAt" DESC);
