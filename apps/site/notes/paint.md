# How the Design C backdrop was made

This note is not published: it lives in `apps/site/notes/`, outside `public/`.

Date: 2026-12-08. Made for the site.

Where the files are: the four sand paintings named below (`light.webp`, `dark.webp`, `phone-light.webp`, `phone-dark.webp`) live at the repository root in `assets/onboarding-paint/`, one copy that the site's styles import and that the app may import for its first-run screen. Everything else here (the sage, dusk and clay palettes, the ink for words) is the site's own and stays in this folder.

Tool: Azizam gateway (`mcp__azizam__run`), workflow `flux2-klein` (FLUX.2 Klein 9B, text to image), 6 steps.

Prompts (no reference images, no named artist, no seed other than the one noted):

- Light, seed 77, 1792x1024: "Large abstract colour-field painting on rough cotton paper, a still horizontal horizon dividing soft layered washes of warm grey, pale sage and faint clay, thin dry-brush scumble, subtle pigment granulation and paper fibres, flat matte, tonal, very low contrast, hushed, vast quiet space, nothing depicted, no shapes, no figures, no text, no light source"
- Phone light: same prompt, seed 77, 832x1216 (a portrait picture, not a crop of the wide one).
- Dark, seed 77, 1792x1024: "Large abstract colour-field painting on dark rough paper, a still horizontal horizon dividing soft layered washes of deep charcoal, dark moss green-grey and faint umber, thin dry-brush scumble, subtle pigment granulation and paper fibres, flat matte, tonal, very low contrast, hushed, vast quiet space, nothing depicted, no shapes, no figures, no text, no light source, no glow"
- Phone dark: dark prompt, seed 77, 832x1216.

An earlier first try (soft hills in sage and rose) was rejected as generic AI "boho" art.

Post-processing (Pillow and NumPy, script kept in `~/.tmp/dc-site/designs/c/proc.py`): centre crop and resize (1600x914 wide, 780x1140 phone); chroma set in OKLab to gain 1.4 (light) or 0.6 (dark) with a hard cap (0.06 light, 0.05 dark); hue pulled away from blue; dark versions lifted in lightness by 14% of the remaining range so the painting reads against the dark page; WebP, quality 74 to 82.

Measured colour (OKLCH chroma; the app's accent is 0.172): light max 0.061, mean 0.025; dark max 0.036; phone light max 0.061; phone dark max 0.023. No pixel with chroma above 0.03 has a hue in 235 to 275 (the app's blue is about 254). No pixel with chroma above 0.07 has a hue in 50 to 90 (the app's orange is about 70). Note: the filled button is ink (chroma 0), so "no more saturated than the button" read literally would need a grey painting; this one stays well below the accent.

Files (all under 180 KB), in `assets/onboarding-paint/`: `light.webp`, `dark.webp`, `phone-light.webp`, `phone-dark.webp`.

## Revision 2 (2026-12-08, lead review)

The light painting looked muddy, so I tried two new light prompts ("bright cream cotton paper, mostly untouched" gave one thin band on yellow cream; "broad transparent washes" gave striped swatches). Both were rejected: too empty, or generic. The shipped light files are the original seed-77 painting, made lighter and cleaner in post: lightness lifted 35% of the remaining range, chroma gain 1.3, cap 0.05 (measured max chroma 0.051, no blue-hued pixel above 0.03). The phone files are the same portrait pictures with the top 40% (light) and 38% (dark) cropped off, so the painted washes sit in the band above the frame on a phone. The dark files are unchanged apart from that crop. The rejected generations are not shipped.

## Revision 3 (2026-12-08): three hue variants for the rail

The four rail panels each use one painting colour. Variants are made from the shipped files (`light`, `dark`, `phone-light`, `phone-dark`) with `~/.tmp/dc-site/page3/hue.py` (Pillow and NumPy, run with `uv run --with pillow --with numpy`): convert to OKLab, keep every pixel's lightness, rotate every pixel's hue by one fixed angle so the chroma-weighted mean hue lands on the target, never exceed a chroma cap, convert back, WebP quality 78.

- Sand: the shipped file, unchanged (panel 1).
- Sage: target hue 140 (`*-sage.webp`, panel 2).
- Dusk, a grey-violet: target hue 305 (`*-dusk.webp`, panel 3).
- Clay: target hue 28 (`*-clay.webp`, panel 4).

No variant is blue (hue 235 to 275, the app's act colour about 254) or orange (50 to 90, the app's needs-you colour about 70). Light variants keep the shipped chroma (peak 0.053 to 0.054, cap 0.061). The dark paintings are nearly grey (peak chroma 0.021 wide, 0.026 phone), so their hue would not show; dark variants are raised to a peak of 0.034 (cap 0.036). The sand dark file is left as shipped. Every variant is at most 147 KB.

## Revision 4 (2026-12-08): ink for words

`ink-light.webp` and `ink-dark.webp` (1200x460) fill the painted words and numerals (`.site-ink`). They are made from the shipped light paintings with Pillow and NumPy (`uv run --with numpy --with pillow`), no new generation:

1. Resize `light-clay`, `light` and `light-sage` to 1200x686 and convert to OKLab.
2. Blend them left to right (clay, sand, sage). The weights are a triangle hand-over raised to the power 1.5, then normalised.
3. Stretch lightness from its 2nd to 98th percentile onto 0.36 to 0.58 (`ink-light`, read on the light page) or 0.80 to 0.95 (`ink-dark`, read on the dark page).
4. Multiply chroma by 4.4 with a cap of 0.115 (`ink-light`) or by 3.0 with a cap of 0.085 (`ink-dark`).
5. Crop rows 113 to 573 and save as WebP, quality 88.

Two earlier tries were rejected: one blend read as muddy brown, and clay to dusk to sage read as a purple gradient.
