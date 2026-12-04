# Brand marks

Copied from the v1 console (`console/src/assets/brands`). One SVG per provider
type, for Cloudflare AI Gateway (`cf_aig`), and per identity provider preset.
Each file is named after the key it is looked up by: the provider types in
`v2/src/providers`, and the preset ids in `lib/issuer-presets.ts`.
`components/brand-icon.tsx` maps them.

ElevenLabs, fal and Deepgram are v2 additions, from the same sources and with
the same edits (below). A custom provider has no vendor and shows lucide's `{}`
(`Braces`) icon, as the custom identity provider does.
`components/brand-icon.test.tsx` checks every provider type has a mark, so a
new provider type must be given one or added to the test's list.

## Model providers and Cloudflare AI Gateway

Taken from [`@lobehub/icons-static-svg`](https://github.com/lobehub/lobe-icons)
(MIT), with three edits applied to each file:

- the generator's `flex:none;line-height:1` inline style is dropped, because
  the wrapper sizes and aligns the mark;
- its `<title>` is dropped, because the mark is always shown beside the
  brand's name;
- gradient ids lose the React `useId` suffix they were generated with, so the
  same mark shown twice on a page references the same stable id.

The colour variant is used where the brand has one that reads on both a light
and a dark background. The rest are single-path marks that take the text colour
through `currentColor`. OpenRouter's mark does too, because its brand colour,
`#C8FF00`, almost disappears on white.

## Identity providers

The outlines come from [`simple-icons`](https://github.com/simple-icons/simple-icons)
(CC0-1.0), with the same edits: the `<title>` and `role` are dropped, and
`height="1em" width="1em"` is added. Auth0 and Clerk are painted in the brand's
own colour. Firebase and Supabase use their official multi-colour artwork.

Deepgram's mark is from `simple-icons` too, painted with `currentColor` (its
brand green is too light on white). fal uses lobe-icons' colour variant
(`fal-color`, one brand red that reads on both backgrounds); ElevenLabs' mark is
single-path and takes the text colour.

The marks are the trademarks of their owners, and identify the service each row
talks to.
