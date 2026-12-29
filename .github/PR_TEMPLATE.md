## Submission Summary

<!-- Briefly describe what this PR adds or updates (e.g., "Add word-synced lyrics, artwork, and info for <artist> & <feat artist> - <song title>"). -->

* **Type:** [ ] New Track  |  [ ] Timing Update  |  [ ] Artwork / Info Update  |  [ ] Metadata / Typo Fix  |  [ ] Removal
* **Files Included:** [ ] `lyrics/<isrc>.ttml.gz`  |  [ ] `artwork/<isrc>.jpeg`  |  [ ] `info/<isrc>.xml.gz`
* **Track Title:**
* **Artist(s):**
* **ISRC:**

---

## Checklist

Please make sure the following are true before submitting:

* [ ] **Valid XML (`.ttml` / `.xml`):** Files are UTF-8 encoded and parse cleanly (no unescaped `&`, `'`, or `"` outside `CDATA`).
* [ ] **Gzip Compressed (`.gz`):** Both `<isrc>.ttml.gz` and `<isrc>.xml.gz` are gzip-compressed (`gzip -t` passes).
* [ ] **Artwork Format (if included):** Saved as `artwork/<isrc>.jpeg` without watermarks or bad upscaling.
* [ ] **Accurate Flags (`<isrc>.xml.gz`):** `<flags>` (`has_lyrics`, `has_artwork`, `instrumental`, `explicit`, `sync_type`) match the actual files included in the repo.
* [ ] **Rich Metadata Included:** Title, Artist(s), Album, Release Year, Duration (`duration_ms`), and ISRC (if available) are accurately filled in.
* [ ] **No Placeholders:** Optional unknown fields are omitted or left blank rather than filled with fake data.
* [ ] **Filename Format:** Named using `<isrc>.ttml.gz`, `<isrc>.jpeg`, and `<isrc>.xml.gz` (or `Artist - Title.ttml.gz` only if no ISRC exists) without special filesystem characters.
* [ ] **Credits Included:** Source of the base lyrics and sync creator are credited in the file metadata.
* [ ] **No Duplicates:** Checked that this exact version of the track isn't already in the repository (unless this is an upgrade).

---

## Notes / Changes Made

<!-- Optional: mention any specific timing fixes, artwork replacements, typo corrections, or special ad-lib handling. -->
