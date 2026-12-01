-- Settings page: how the sign-in pages look, and the seller terms with who accepted which version.
-- Adds three tables and one nullable column; changes no existing data.

-- AlterTable
ALTER TABLE "VendorUser" ADD COLUMN     "termsVersion" INTEGER;

-- CreateTable
CREATE TABLE "PortalSetting" (
    "shop" TEXT NOT NULL,
    "brandColor" TEXT,
    "portalLabel" TEXT,
    "panelHeading" TEXT,
    "panelPoints" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "panelFoot" TEXT,
    "signInTitle" TEXT,
    "signInLead" TEXT,
    "signUpTitle" TEXT,
    "signUpLead" TEXT,
    "helpText" TEXT,
    "termsDraftTitle" TEXT,
    "termsDraftBody" TEXT,
    "termsDraftAt" TIMESTAMP(3),
    "termsDraftBy" TEXT,
    "updatedBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PortalSetting_pkey" PRIMARY KEY ("shop")
);

-- CreateTable
CREATE TABLE "TermsVersion" (
    "id" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "title" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "mustAccept" BOOLEAN NOT NULL DEFAULT true,
    "publishedBy" TEXT,
    "publishedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TermsVersion_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TermsAcceptance" (
    "id" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "vendorUserId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "via" TEXT NOT NULL,
    "ip" TEXT,
    "userAgent" TEXT,
    "acceptedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TermsAcceptance_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "TermsVersion_shop_version_key" ON "TermsVersion"("shop", "version");

-- CreateIndex
CREATE INDEX "TermsAcceptance_shop_version_idx" ON "TermsAcceptance"("shop", "version");

-- CreateIndex
CREATE UNIQUE INDEX "TermsAcceptance_vendorUserId_version_key" ON "TermsAcceptance"("vendorUserId", "version");

-- AddForeignKey
ALTER TABLE "TermsAcceptance" ADD CONSTRAINT "TermsAcceptance_vendorUserId_fkey" FOREIGN KEY ("vendorUserId") REFERENCES "VendorUser"("id") ON DELETE CASCADE ON UPDATE CASCADE;

