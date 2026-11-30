-- Nov 28, 2026: the scan no longer labels sizes "measured"/"approximate" (Depth Anything 3 cross-check removed).
-- A room's scale status is derived from its layout: "user_corrected" when scale_correction is set, else "from_video".
ALTER TABLE rooms DROP COLUMN IF EXISTS scale_label;
