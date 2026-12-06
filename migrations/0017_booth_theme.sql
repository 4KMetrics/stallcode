-- Phase-1 booth theming: a vendor-chosen accent color + a light/dark base. Both
-- columns are nullable, so every existing page keeps the default dark theme with
-- ZERO change — the save and render paths treat NULL as "no override". theme_accent
-- is a validated #rrggbb hex; theme_bg is the allowlist 'light' | 'dark'. These
-- values feed a raw <style> block on the public booth page, so they are validated
-- at the API boundary before they're stored AND re-validated at the render boundary
-- before they're emitted (see render.ts isValidThemeAccent / isValidThemeBg).
ALTER TABLE booth_pages ADD COLUMN theme_accent TEXT;
ALTER TABLE booth_pages ADD COLUMN theme_bg TEXT;
