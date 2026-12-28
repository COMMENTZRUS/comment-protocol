-- Add user-level FTDP Data Union streaming preference (enabled by default; controllable in Profile Settings).
ALTER TABLE "User"
  ADD COLUMN IF NOT EXISTS "ftdpConsentGranted" BOOLEAN NOT NULL DEFAULT true;
