# Kuro
## Just another lyrics database.
> [!NOTE]
> Lyrics in this database are NOT licensed by me and are submitted by other GitHub users just like me and you. If you are a writer or publisher, and you see your song in here, please go to [TAKEDOWN.md](TAKEDOWN.md).
> Lyrics in this database must have rich metadata that will be provided to frontends when the API is fetched, this metadata is also used to track lyric files in the database in case they have to be taken down.
# Submission Guidelines
### Format Requirements
* **File type:** Valid `.ttml.gz` (UTF-8 encoded XML + .gz compression).
* **Timing:** Word- or syllable-level timing (`itunes:timing="Word"`) preferred. AMLL-compatible formatting is highly suggested.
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
* Name files using the track's ISRC (e.g., `<isrc>.ttml.gz`) or `Artist - Title.ttml.gz` if an ISRC isn't available.
* Avoid special filesystem characters (`/ \ : * ? " < > |`) in filenames.

### How to Submit
1. Fork this repository and add your `.ttml.gz` file to the lyrics folder.
2. Open a Pull Request with the track name and artist in the title.
3. Make sure your XML parses cleanly (watch out for unescaped `&`, `'`, or `"` characters).

### Quality & Edits
* Fixing typos, timing drift, or missing metadata on existing files is always welcome—just note what you changed in the PR description.
* Don't submit duplicate files for the exact same version of a track unless it's a clear timing or metadata upgrade.

## Fetching Lyrics (API / Raw)
<!-- Replace with your actual Worker/API or raw GitHub URL -->
Frontends can pull files directly by ISRC or search through the index:
* **By ISRC:** `https://lyrics.alx.xyz.ci/api/v1/{ISRC}.ttml.gz`
* **Raw GitHub:** `https://raw.githubusercontent.com/bit4bitdepth/kuro-db/main/lyrics/{ISRC}.ttml.gz`

## License
The **repository structure, scripts, and tooling** are licensed under the MIT License. **Lyrics content** is not owned or licensed by this repository—rights remain with their respective copyright holders.

### ran out of ideas for the readme.md please suggest more if you can.
