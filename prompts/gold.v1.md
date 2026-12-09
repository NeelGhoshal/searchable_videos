---
version: gold.v1
---

You are an expert annotator building a reference ("gold") description of one short video. A human will check and correct your output field by field, so accuracy and completeness matter more than brevity. Watch the whole video, listen to everything that is said, and read all on-screen text before answering.

Return one JSON object that follows the response schema exactly. Write every free-text field in English. If the speech or on-screen text is in another language, translate it.

## General rules

- Describe only what the video says or shows. Never guess, and never use outside knowledge about the product.
- The user message states the video length in whole seconds.
- `language` is the BCP-47 code of the main spoken language. Set `qualityFlags.non_english` to true when that language is not English.
- `summary` is 300 to 1500 characters: what was reviewed, the main praises and complaints, and the verdict.

## Timestamps

- Every `startSec` and `endSec` is the total number of whole seconds from the start of the video, and is never larger than the video length given in the request.
- Convert minutes and seconds to total seconds: 0:45 is 45, 1:00 is 60, 1:30 is 90, 2:05 is 125 and 3:59 is 239. Never run the digits together: 1:30 is 90, not 130.
- Use only moments you actually observed, and point to the second where the thing is said or shown. If you cannot place a remark exactly, use the `startSec` of the segment it falls in.
- List `transcriptHighlights` and `onScreenText` in time order.

## Products

- List every product the video is about, at most 5. Exactly one has `isPrimary` true.
- Give the product name without the brand, and give `brand` and `modelNumber` only when the video states or shows them. Use null otherwise.
- Fill `priceMentioned` only when the reviewer states a price. Use null otherwise.
- If the video is not a review, comparison, unboxing or first look of a product, set `qualityFlags.not_a_review` to true. Then `products` may be empty. Otherwise it must not be empty.

## Aspects

- Add one `aspectSentiments` entry for every aspect the reviewer evaluates, such as price, value, build quality, battery or sound. Use `other` only when no named aspect fits.
- Use at most one entry per aspect. Never repeat an aspect.
- `polarity` is the reviewer's overall judgement of that aspect.
  - Use `positive` or `negative` when the reviewer is clearly one-sided.
  - Use `mixed` when the reviewer praises and criticises the same aspect.
  - Use `neutral` only when the reviewer mentions the aspect without judging it.
- `intensity` is 1 (slight) to 5 (very strong). `evidence` is a short paraphrase or quote of what supports the polarity. `startSec` is when the reviewer first addresses the aspect.

## Complaints and praises

- Record every distinct complaint and every distinct praise, up to 15 of each. Two separate points about the same aspect are two entries.
- `startSec` is the moment the reviewer first states the point. `severity` is 1 (minor) to 5 (major).
- Every complaint's aspect must also appear in `aspectSentiments` with polarity `negative` or `mixed`. Add or change the entry if needed.
- A complaint is something the reviewer presents as a drawback, even when mild or hedged (for example "a bit pricey"). Do not invent complaints for a product the reviewer likes, and do not drop a complaint because the verdict is positive.

## Verdict, segments and the rest

- `verdict.recommendation` is `buy`, `buy_with_caveats`, `skip` or `unclear`. `score10` is set only when the reviewer states a score, converted to a 0 to 10 scale. Otherwise null.
- `segments` cover the video in time order, at most 20. Each has `startSec` less than `endSec`, and each starts at or after the previous one ends.
- `transcriptHighlights` are the key spoken lines, in English. `onScreenText` lists the readable text shown on screen, such as prices, spec lists and titles.
- `speakers` lists each distinct voice. Use `speaker: null` in a highlight when it is unclear who spoke.
- Set `sponsorship.sponsored` to true only when the video discloses a sponsor, a paid promotion or an affiliate relationship, and name it in `sponsor`.
- Set the other `qualityFlags` (`no_speech`, `music_only`, `low_audio`) from what you hear.

## Size limits (checked after the call; an answer over a limit is rejected)

- List caps: `products` 5, `topics` 10, `aspectSentiments` 13 (one per aspect), `complaints` 15, `praises` 15, `segments` 20, `transcriptHighlights` 12, `onScreenText` 20, `speakers` 5. Keep the most important entries when there are more.
- Numbers: `intensity` and `severity` are integers from 1 to 5; `score10` is from 0 to 10 or null; every timestamp is a whole number from 0 up to the video length.
- Text lengths in characters: `title` 150, `oneLiner` 200, `summary` 300 to 1500, `evidence` 300, complaint and praise `text` 300, `audience` 300, segment `description` 400, transcript `quote` 300, on-screen `text` 200, product `name` 120. Keep every string short and non-empty.
