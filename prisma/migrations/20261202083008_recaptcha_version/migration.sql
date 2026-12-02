-- CreateEnum
CREATE TYPE "RecaptchaVersion" AS ENUM ('v2', 'v3');

-- AlterTable
ALTER TABLE "PortalSetting" ADD COLUMN     "recaptchaVersion" "RecaptchaVersion" NOT NULL DEFAULT 'v3';
