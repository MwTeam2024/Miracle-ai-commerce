-- Development stores in "test" COD mode: the confirmation code, encrypted, for the app admin only (never sent to AI surfaces).
ALTER TABLE "checkouts" ADD COLUMN "otpTestCodeEnc" TEXT;
