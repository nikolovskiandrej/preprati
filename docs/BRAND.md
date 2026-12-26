# Brand

## Wordmark

- Always **`preprati.`** — lowercase Latin letters, bold, with the period. Never "Preprati", "PREPRATI", "PrePrati" or Cyrillic, in any locale.
- The logo wordmark is vector outlines (`src/client/brand/geometry.ts`) of **Outfit ExtraBold** (SIL Open Font License), tracked −0.03em, with the "ti" pair opened slightly. A thin round-joined stroke of the same colour softens the corners, echoing the hand-made mark. Outlining guarantees identical rendering everywhere and frees the UI typeface choice.
- Letters take the text colour (charcoal on light, cream on dark). The period is **always tangerine**.

## Mark

A hand-cut paper plane, split into wing and keel by a slit, trailing a looping hand-drawn line. Vectorised from the supplied concept (`Современ концепт за бренд Препрати.png`) and traced against it.

| Asset                                                                                                       | Use                                                            |
| ----------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| Full mark (plane + long looping trail + three spark dashes)                                                 | Home send surface (`HeroMark`), draws itself once on arrival   |
| Compact mark (plane + short loop)                                                                           | Header lockup, intro, favicon, app icons, QR image exports     |
| `public/favicon.svg`, `favicon-32.png`, `apple-touch-icon.png`, `icon-192/512.png`, `icon-maskable-512.png` | Browser and home-screen icons, generated from the compact mark |

Keep the mark tangerine. On the home page its trail starts at the "Send files" button: the picture says "from here to there" about that one action. Don't add effects, outlines or gradients, and don't use the concept image itself in the product.

## Colour

| Token     | Hex       | Its one job                                      |
| --------- | --------- | ------------------------------------------------ |
| Cream     | `#FFF7ED` | The ground of every page                         |
| White     | `#FFFFFF` | The surfaces things sit on                       |
| Tangerine | `#F97316` | The plane, the one main action, progress         |
| Peach     | `#FFEBD2` | Links: sharing files for later, and opening them |
| Charcoal  | `#252525` | Text; the one dark button (create a share link)  |

The logo peach `#FED7AA` stays in the mark and icon artwork; surfaces use the lighter wash above. Derived shades (in `src/client/styles/tokens.css`) exist only for contrast and states: accent ink `#B8400B` for small tangerine text on light (tangerine on cream is just 2.8:1), muted text `#665B50`, hairlines, the tonal fill of secondary buttons, and sparing success/danger colours that always come with an icon and words.

- **Strong colour is scarce.** A first view holds the plane and one filled tangerine action. Everything else is tonal (secondary buttons) or white with a hairline (buttons sitting on the cream).
- **One filled action per view.** When a list has several files, "Download all" / "Save all" is filled and the per-file buttons are tonal.

## Surfaces

One cream ground, white cards with a single soft warm shadow, two radii (14 px for things you press, 26 px for what holds them). No coloured halves, no heavy rules.

- **Home:** headline and receiving on the left, the send surface on the right with Quick Transfer's explanation under a hairline; a peach strip for Share Files; three privacy points. On phones: headline, send surface, receiving, then the explanation.
- **Flows:** "Your files" and the live card are two cards with level tops. The live card opens with the flight path.

## The flight path

The one recurring device (`brand/FlightPath.tsx`): a slim line from here to there with the compact plane on it, at the top of the live card. The plane's position is where the files are; while they move, the line is the progress bar. Dashed ahead means not linked yet, solid means linked, a gap means the link was lost, and a square half way is a copy kept on preprati. On link pages (Share Files and the recipient's page) it sits on peach. It never shows whether a transfer is direct or relayed.

- **Primary buttons:** tangerine with a **charcoal** label (5.5:1). White on tangerine (2.8:1) is not used.
- **QR codes:** always charcoal on white with a 4-module quiet zone, even in dark mode.

## Typography

**Manrope Variable** (self-hosted via Fontsource; Latin, Latin Extended and Cyrillic including Ѓ Ќ Ѕ Ј Љ Њ Џ for Macedonian) for all interface text:

- Display headline: 700, −0.047em, tight leading, 46–72px (`From here to there.`)
- Screen titles: 700, −0.042em, 32–44px. Card titles 700 at 20px. Body: 500 at 17px. Numbers use tabular figures. Only the pairing code is heavier (800): it is read aloud and typed.
- No all-caps labels, no monospace, no decorative arrows on buttons.

## Motion

One orchestrated moment per screen; everything else answers an action. One curve, `cubic-bezier(0.2, 0, 0, 1)`; 150 ms for controls, 260 ms for surfaces.

- **Intro (≤1.25 s, once per session, home only):** outline draws → fill lands with a small spring → loop draws → wordmark wipes in → the lockup flies into the header (shared-layout transition). Skipped for deep links, automation and `prefers-reduced-motion`.
- **Hero:** the trail draws itself once; the plane leans forward when "Send files" is hovered, focused or files are dragged over.
- **State changes:** the new state fades in; the old one leaves at once, so a button never waits on an animation; dialogs scale (desktop) or slide up as sheets (phones); copy confirmations morph the icon into a check.
- **Progress:** the flight path for transfers and uploads (spring-smoothed); plain bars for per-file downloads.
- Transform/opacity only; `MotionConfig reducedMotion="user"`.

## Voice

Plain, specific and calm. Say what happens ("Encrypt & create link", "Delete Share"), say what went wrong and what to do next, never over-promise privacy ("Anyone with the complete link can download them").

## Notea attribution

"Made by" + the Notea mark + "Notea", small, in the footer. It links to `NOTEA_URL` when configured.

The mark is transparent on both appearances, with no tile behind it:

- Light: Notea's dark green mark (`src/client/assets/notea-logo.png`), cut from the original artwork `Pasted image.png`.
- Dark: Notea's own mint mark (`src/client/assets/notea-logo-on-dark.png`), the version noteawork.com shows on its dark pages. The dark green would disappear on a dark background.

Both files are 130×96 px, trimmed to the mark, with the original proportions (about 1.35:1). The footer sets only the height, so the width always follows that ratio.

## Settings

Appearance (System / Light / Dark) and language (English / Македонски) live in the Settings dialog, opened from the header. Entry pages carry no theme or language switches.

## Dates and numbers in Macedonian

Chrome has no Macedonian data for dates, numbers or relative times, so `lib/formatMk.ts` formats them where the browser can't (checked against Node's full ICU in `tests/client/format-mk.test.ts`).
