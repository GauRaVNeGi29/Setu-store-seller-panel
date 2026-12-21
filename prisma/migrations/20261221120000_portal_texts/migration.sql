-- Language / Translations: the team's own wording for the Vendor Panel's written text. Additive.
-- A row exists only where the team changed a built-in text.
CREATE TABLE "PortalText" (
    "shop" TEXT NOT NULL,
    "id" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "value" TEXT NOT NULL,
    "updatedBy" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "PortalText_pkey" PRIMARY KEY ("shop", "id")
);
