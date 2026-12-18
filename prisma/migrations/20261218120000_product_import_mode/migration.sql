-- How an uploaded product file treats products the vendor already has:
-- overwrite the matching ones (the default, and what every earlier upload did),
-- or add every product in the file as a new one. Additive.
CREATE TYPE "ImportMode" AS ENUM ('overwrite', 'add_new');
ALTER TABLE "ProductImportJob" ADD COLUMN "mode" "ImportMode" NOT NULL DEFAULT 'overwrite';

-- An import in "overwrite" mode looks up the vendor's product that carries a SKU of the file.
CREATE INDEX "MarketplaceProduct_skus_idx" ON "MarketplaceProduct" USING GIN ("skus");
