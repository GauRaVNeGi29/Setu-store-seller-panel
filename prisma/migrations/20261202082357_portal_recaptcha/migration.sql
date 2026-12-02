-- AlterTable
ALTER TABLE "PortalSetting" ADD COLUMN     "recaptchaSecretEnc" TEXT,
ADD COLUMN     "recaptchaSecretHint" TEXT,
ADD COLUMN     "recaptchaSiteKey" TEXT;
