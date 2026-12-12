# Design tokens: art direction

Product: a privacy-first mail client that shares its look with the unlisted site (https://unlistd.xyz).

## Direction

- **Navy neutrals (hue 218)**, copied from the site: app #hsl(218 28% 5%), frame hsl(218 30% 8.4%), hairlines at 8% / 15%. Dark is primary and default; light exists only via data-theme="light".
- **One accent: the mail tool mint (hue 158)**, used for primary action, unread dot, selection, focus ring.
- **Type:** Hanken Grotesk (UI) and Geist Mono (dates, counts, sizes, labels), self-hosted via @fontsource-variable (OFL).
- **Radii 6/10/14, frame 18px**; pills for tags. 10px frame around the viewport.
- **Motion 120/180/260ms**, ease cubic-bezier(.22,1,.36,1); collapses under prefers-reduced-motion.

## Security states (distinct by hue, icon and label)

| State                    | Hue       | Icon (Phosphor) | Label                |
| ------------------------ | --------- | --------------- | -------------------- |
| Transport only (weakest) | amber 78  | `ShieldWarning` | Transport only       |
| Encrypted at rest        | cyan 215  | `LockSimple`    | Encrypted at rest    |
| End-to-end               | green 152 | `LockKey`       | End-to-end encrypted |

Amber/cyan/green are separated in hue and lightness. The accent (mint, HSL hue 158) is close
to the end-to-end green, so a state is never shown with colour alone: icon and label always carry it.

## Usage

- `@import "@pm/ui/tokens.css"` then `@import "@pm/ui/tailwind.css"` after `tailwindcss`.
- Theme: `applyTheme("dark" | "light" | "system")` sets `data-theme` on `<html>`;
  without the attribute `prefers-color-scheme` decides.
- Tailwind utilities map to tokens (`bg-app`, `text-fg-2`, `border-line`, `text-sm`...).
  The default Tailwind palette is disabled on purpose.

## Contrast

Computed (OKLCH to sRGB, WCAG 2.x) for primary/secondary/tertiary text, accent, the three
security colours and danger on app/sidebar/surface backgrounds: all >= 5.4:1 in both themes
(min: tertiary dark 5.6, accent light 5.4). Disabled text is intentionally lower.
