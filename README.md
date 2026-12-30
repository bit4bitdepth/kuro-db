#### I luv u, can we have a partnership ❤️‍🔥
# Kuro
## Just another lyrics database.

> [!NOTE]
> Lyrics in this database are NOT licensed by me and are submitted by other GitHub users just like me and you. If you are a writer or publisher, and you see your song in here, please go to [TAKEDOWN.md](TAKEDOWN.md).
> Lyrics in this database must have rich metadata that will be provided to frontends when the API is fetched; this metadata is also used to track lyric files in the database in case they have to be taken down.

## Endpoints & Storage

Frontends can pull lyrics, artwork, and track metadata by ISRC from the Worker API (no file extension on API paths) or fall back to raw GitHub files:

* **Lyrics (`.ttml.gz`):**
  * API: `https://lyrics.alx.xyz.ci/api/v1/{isrc}`
  * Raw GitHub: `https://raw.githubusercontent.com/bit4bitdepth/kuro-db/main/lyrics/<isrc>.ttml.gz`
* **Artwork (`.jpeg`):**
  * API: `https://lyrics.alx.xyz.ci/get-artwork/{isrc}`
  * Raw GitHub: `https://raw.githubusercontent.com/bit4bitdepth/kuro-db/main/artwork/<isrc>.jpeg`
* **Track Info (`.xml.gz`):**
  * API: `https://lyrics.alx.xyz.ci/get-info/{isrc}`
  * Raw GitHub: `https://raw.githubusercontent.com/bit4bitdepth/kuro-db/main/info/<isrc>.xml.gz`

### `/get-info/` Schema
`/get-info/{isrc}` returns UTF-8 XML compressed with gzip (stored on disk as `<isrc>.xml.gz`).

* **Root (`<track>`):**
  * `isrc` (attribute): Track ISRC identifier (`<isrc>`).
* **`<flags>`:**
  * `has_lyrics`: Boolean (`true` / `false`) indicating whether lyrics exist for the track.
  * `has_artwork`: Boolean (`true` / `false`) indicating whether `<isrc>.jpeg` exists.
  * `instrumental`: Boolean (`true` / `false`) indicating whether the track is instrumental.
  * `explicit`: Boolean (`true` / `false`) indicating explicit content.
  * `sync_type`: Timing granularity (e.g., `syllable`, `word`, `line`, or plain/unsynced).
* **`<media>`:**
  * `duration_ms`: Track length in milliseconds (e.g., `214000`).
  * `source`: Provenance or provider tag for the entry (e.g., `lyricfind`).
* **`<credits>`:**
  * `title`: Track title (wrapped in `CDATA` when needed for punctuation or non-ASCII text).
  * `artist`: Artist name(s).
  * `label`: Record label or imprint.

Keep `<flags>` accurate to what is actually stored in the repo so clients don't request missing `.ttml.gz` or `.jpeg` assets.

## Submission Guidelines

### Format Requirements
* **Lyrics:** Valid `.ttml.gz` (UTF-8 encoded XML + gzip). Word- or syllable-level timing (`itunes:timing="Word"`) is preferred; AMLL-compatible formatting is recommended.
* **Artwork:** Standard `.jpeg` named `<isrc>.jpeg` (avoid upscaled junk or watermarks).
* **Info:** Valid XML compressed with gzip as `<isrc>.xml.gz` (must be gzipped on disk and in responses).
* **No placeholders:** Leave unknown optional fields blank or omit them instead of adding fake/placeholder values.

### Required Metadata
Include accurate identifiers so frontends can match tracks reliably and files can be tracked if a takedown is requested:
* **Track Title** & **Artist(s)**
* **Album** & **Release Year**
* **ISRC** (strongly preferred for exact matching)
* **Duration**
* **Source / Credits** (e.g., where the base lyrics came from and who synced them)

*(Optional: UPC/EAN, MusicBrainz IDs, BPM, key, and audio-analysis tags are supported and passed through to frontends.)*

### Naming & Folder Structure
* `lyrics/<isrc>.ttml.gz` (or `Artist - Title.ttml.gz` only if no ISRC exists)
* `artwork/<isrc>.jpeg`
* `info/<isrc>.xml.gz`
* Avoid special filesystem characters (`/ \ : * ? " < > |`) in filenames.

### How to Submit
1. Fork this repository and add your `.ttml.gz` (and optional `.jpeg` / `.xml.gz`) files to their respective folders.
2. Open a Pull Request with the track name and artist in the title.
3. Make sure your XML and gzip streams are valid (watch out for unescaped `&`, `'`, or `"` outside `CDATA`, and verify `gzip -t` before opening the PR).

### Quality & Edits
* Fixing typos, timing drift, artwork mismatches, or missing metadata on existing files is always welcome—note what you changed in the PR description.
* Don't submit duplicate files for the exact same version of a track unless it's a clear timing, artwork, or metadata upgrade.

### What do I submit?
* You submit everything, if you bring a lyrics file, you must also bring a file for the information and artwork
* You can get this data from any source you are authorized to access, such as MusicBrainz or streaming services with public APIs.

## License
The **repository structure, scripts, and tooling** are licensed under the MIT License. **Lyrics content** is not owned or licensed by this repository—rights remain with their respective copyright holders.
