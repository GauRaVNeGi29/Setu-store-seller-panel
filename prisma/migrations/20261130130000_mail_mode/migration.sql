-- Mail: a Test / Live switch chosen in the app (Mail → Settings).
-- Existing rows start in Test, which is how they already behaved.
ALTER TABLE "MailSetting" ADD COLUMN "mode" TEXT NOT NULL DEFAULT 'test';
