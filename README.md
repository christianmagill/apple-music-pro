# Apple Music Pro

Apple Music Pro is a supercharged extension for power users, designed to make finding, queuing, and playing your music completely seamless. Powered by a lightning-fast local database, it brings advanced library management to Raycast.

![Apple Music Pro](metadata/apple-music-pro-1.png)

## Features

### Search & Ranking

- Navigate your entire library from one place using a unified search view that aggregates songs, albums, artists, and playlists into a single screen.
- Find tracks even with typos or half-remembered titles. A multi-tier matching engine (BM25 keyword ranking plus a character-level fuzzy fallback) forgives spelling mistakes so you don't have to be exact.
- Search the way you'd type. Leading articles are ignored ("the beatles" ➔ "beatles"), and run-together or split spellings match either way ("shadowboxing" ➔ "Shadow Boxing").
- Get smarter results tailored to your taste. Search ranking factors in your play history, recent listens, favorites, and ratings to surface the best matches first.
- Enjoy search results that learn from you. The extension remembers your past selections for specific queries, making your favorite tracks bubble up faster.
- Experience zero lag, even on massive libraries. The entire search engine—including fuzzy matching and scoring—is built in compiled Swift for instant keystroke-to-result speeds.

### Search Filters & Exact Matching

Refine any search with inline `--` filters and force exact matches with quotes. Filters **narrow** your results—they subtract, never re-rank—and you can stack as many as you like, with or without search text. Because a filter only applies to the entity types that actually have that attribute, filters on their own act as a browse: `--albums --fav` lists every favorited album, newest first.

**Filters**

| Filter                                         | Matches                   | Examples                                  |
| ---------------------------------------------- | ------------------------- | ----------------------------------------- |
| `--songs` `--albums` `--playlists` `--artists` | Limit to one type         | `radiohead --albums`                      |
| `--fav` / `--unfav`                            | Favorited / not favorited | `--fav --songs`                           |
| `--smart` / `--manual`                         | Smart / regular playlists | `--playlists --smart`                     |
| `--5` `--4+` `--3-4` `--0`                     | Star rating (0–5)         | `--4+` (four stars and up)                |
| `--plays:N`                                    | Play count                | `--plays:25+` · `--plays:5-20`            |
| `--len:N`                                      | Track length              | `--len:5m+` · `--len:90s` · `--len:3m-5m` |
| `--added:…`                                    | Date added                | `--added:2024+` · `--added:30d` · `--new` |
| `--played:…`                                   | Last played               | `--played:2023-`                          |
| `--released:…`                                 | Release date              | `--released:2019-2025`                    |

**Number & date syntax**

- **Bounds and ranges** apply to ratings, play counts, and length: `N` (exactly), `N+` (at least), `N-` (at most), `N-M` (between). Length takes a unit—`s` for seconds or `m` for minutes (`90s`, `5m`).
- **Dates** can be absolute—a year (`2019`), month (`2019-06`), or day (`2019-06-15`)—or a relative age using `d`/`m`/`y` for days/months/years (`30d`, `6m`, `2y`). Add `+` or `-` to set the direction, or give a range `A-B`:
  - `--released:2019+` (2019 or later) · `--released:2019-` (up to 2019) · `--released:2019-2025` (within the span).
  - `--added:30d` (added in the last 30 days—same as `--new`) · `--added:30d+` (added more than 30 days ago).

**Sorting**

`--sort:` sets the result order. On a browse (filters, no search text) it orders the whole set; on a text search it reorders the matches—results are found by relevance first, then sorted by your keys, so `radiohead --sort:plays` gives Radiohead matches by play count (not the whole library).

| Sort key                            | Orders by     | Natural default |
| ----------------------------------- | ------------- | --------------- |
| `--sort:added`                      | Date added    | newest first    |
| `--sort:released`                   | Release date  | newest first    |
| `--sort:plays`                      | Play count    | most first      |
| `--sort:played`                     | Last played   | most recent     |
| `--sort:rating`                     | Star rating   | highest first   |
| `--sort:title`                      | Title         | A→Z             |
| `--sort:artist`                     | Artist        | A→Z             |
| `--sort:album`                      | Album         | A→Z             |
| `--sort:track`                      | Track number  | 1→N             |
| `--sort:random` / `--sort:shuffle`  | Random order  | —               |

- **Direction.** Append `+` (ascending) or `-` (descending) to override the default—`+`/`-` always mean up/down the values: `--sort:plays+` (fewest plays first), `--sort:added+` (oldest first), `--sort:title-` (Z→A).
- **Multiple keys.** Stack `--sort:`—the first is primary, the rest break ties: `--fav --sort:artist --sort:album --sort:track` groups favorites by artist, then album, in track order.
- **Shuffle** stays put as you page through results; press `⌘⇧M` to reshuffle.

**Export to a playlist**

Any search or filter browse that contains songs offers an **Export Song Results to Playlist…** action. It freezes the *entire* result set — however you've filtered, sorted, or shuffled it, not just the rows on screen — into a new playlist. Pair it with `--sort:shuffle` to snapshot a random mix, or `--rating:5 --sort:plays` to bottle your most-played five-star tracks. Songs only (a playlist is a track list); album/artist/playlist browses don't offer it.

**Exact matching with quotes**

Wrap a word in double quotes to opt out of fuzzy matching—it then has to appear **exactly**, on a word boundary (capitalization and accents aside):

- `"blu"` finds **Blu**, not Blue.
- `"jay-z"` finds **Jay-Z**, not Jay Z.

Quotes work per word, so you can mix exact and fuzzy terms in the same query.

### Playback & Queue

- Queue music without interrupting your flow. Add tracks using Play, Play Next, or Play Later modes—switchable globally or per-action—without stopping the current song.
- Manage your queue without leaving Raycast. Use DACP to view, reorder, or clear upcoming tracks, and browse your history to instantly rate or favorite recently heard songs.
- Save the perfect queue for later by snapping your Now Playing, Playing Next, and Continue Playing lists into a permanent playlist.
- Control shuffle behavior by context. Keep albums playing in their original sequence, while letting playlists automatically shuffle for a fresh mix every time.
- Discover hidden gems in long playlists. Shuffle the tracklist view on the fly so you can pick a fresh mix of songs without scrolling past the same ones, all without changing global app settings.
- View and control playback from the Menu Bar. Instantly see what's playing and manage your music with a sleek, lightweight widget.

### Library Management

- Organize your messy library. Surface duplicate albums, permanently delete the extras, and safely swap the "Keeper" version into your existing playlists while perfectly preserving track positions, ratings, and favorites.
- Add tracks to playlists with confidence. The playlist picker shows full folder paths for organization and features a built-in warning to prevent duplicate additions.
- Share music easily. Instantly generate and copy Apple Music or Spotify URLs for any track or album in your library.

### Artist Relationships & Discovery

- Unite scattered discographies. Manage artist aliases to group different stage names and monikers under a single, unified profile so all their music lives in one place.
- Map your music's DNA. Link solo artists to their bands by managing Member Rosters and Group Affiliations. The extension seamlessly handles the complex connections behind the scenes.
- Discover connected music instantly. Artist pages dynamically organize releases into distinct sections for Albums, Solo Projects, Group Projects, and Member Collaborations, ensuring you never miss a side project or joint release.
- Let AI do the heavy lifting. When editing a specific artist's roster, use the ✨ AI Suggestion tool to automatically research band members. It instantly cross-references its findings against your local database for safe, accurate additions.
- Resolve shared name conflicts. Split artists who share the exact same name into distinct profiles, allowing you to manually manage album attribution to the correct person for a flawlessly accurate library.
- Curate everything from a master dashboard. Open the "Manage Relationships" command to oversee all your active aliases, member rosters, and group affiliations in one centralized view.
- Extract members from collaborative titles. The "Manage Relationships" command automatically detects joint artists (like "Artist A, Artist B & Artist C") and surfaces them as ready-to-approve suggestions so you can rapidly build your knowledge graph!

### Lyrics

- View synced and plain lyrics for the currently playing track, sourced from the open LRCLIB community database.
- Sing along with time-synced scrolling. When LRCLIB has timestamps, the current line highlights and advances in time with playback.
- Find that song stuck in your head. The "Find Song by Lyrics" command cross-references a remembered phrase via Genius search against your local library to identify the exact track.

### Sync & Storage

- Keep data fresh without draining your battery. Notification-driven syncing updates the cache only when Music.app changes occur, ensuring new tracks appear in seconds while saving CPU.
- Handle massive libraries with ease. A compiled Swift engine ingests your library straight from Music.app into a local SQLite cache, keeping syncs and artwork extraction fast even for huge collections.
- Display album artwork in lists and detail views with a single toggle. Covers are extracted from Music.app on rebuild and stored locally (~45 MB per 1,000 albums); disable to save disk and fall back to icons.
- Enhance your library visuals. Automatically pull down missing artist artwork via an optional Discogs API integration (requires free access token).
- Get artwork for tracks not stored locally. Apple Music catalog tracks you haven't downloaded locally are automatically shown with artwork pulled from the iTunes Search API.

## Setup & Onboarding

On first launch, the extension will automatically begin building a highly optimized local cache of your library directly from Music.app. Large libraries may take a few moments to sync the first time.

### Required Permissions

Because Apple Music Pro acts as a deep integration with your Mac, macOS will prompt you for a few standard permissions as you use it:

- **Automation (Music):** macOS will prompt you the first time the extension reads your library or controls playback.
- **Automation (Shortcuts Events):** macOS will prompt you the first time you queue music with Play Next or Play Later.

### Unlocking Advanced Functionality

To get the absolute most out of the extension, you can enable these advanced features:

- **Automatic Library Sync**
  Raycast requires background commands to be turned on manually. To keep your cache current as your library changes, enable **Background Refresh** for _Background Library Sync_ in Raycast Settings (⌘ ,) → Apple Music Pro → Background Library Sync. Without it, your cache stays static until you run _Rebuild Music Cache_.

- **Advanced Queue Management (Play Next / Play Later)**
  To safely communicate with the Apple Music queue, the extension uses a bundled macOS Shortcut. The first time you use Play Next or Play Later, you will be prompted to install the `"Raycast Apple Music Pro"` Shortcut (its name carries a version suffix, e.g. `(v2)`). Accept the "Add Shortcut" dialog to unlock these commands.

- **View & Reorder Queue**
  To view and manipulate your upcoming tracks, the extension requires Apple's Home Sharing feature. Go to `System Settings > General > Sharing`, turn on **Media Sharing**, click the `(ⓘ)` icon, check **Home Sharing**, and enter your Apple ID.

- **Find Song by Lyrics**
  Unlock the ability to identify tracks from a remembered lyric phrase. Get a free API token from [genius.com/api-clients](https://genius.com/api-clients) and paste it into the extension preferences.

- **High-Quality Artist Artwork**
  Automatically fetch missing artist images for your library. Get a free personal access token at [discogs.com/settings/developers](https://www.discogs.com/settings/developers) and paste it into the extension preferences.

## Commands

| Command                          | Description                                                                                                                                              |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Search Music Library**         | Unified search across songs, albums, artists, and playlists                                                                                              |
| **Browse Artists**               | Browse your library by artist, drill into album grids and tracklists                                                                                     |
| **Manage Relationships**         | Dashboard for aliases, member rosters, group affiliations, split artists, and AI-detected roster suggestions                                             |
| **View Favorite Albums**         | Browse your loved/favorited albums in a grid view                                                                                                        |
| **View Current Song**            | Details and lyrics for the currently playing track; time-synced sources highlight the current line. Toggle the sidebar inline (preference is remembered) |
| **View Queue**                   | View and manage the playback queue (reorder, remove, clear)                                                                                              |
| **View Playlists**               | Browse playlists organized by folder hierarchy                                                                                                           |
| **View Recently Added**          | Browse songs added to your library, newest first; filter by 7/30/90 days or all time                                                                     |
| **Find Duplicates**              | Surface multi-version albums; consolidate via replace-in-playlists or removal                                                                            |
| **Find Song by Lyrics**          | Identify a song from a remembered lyric phrase via Genius search                                                                                         |
| **Menu Bar Player**              | Menu bar widget showing current track with controls                                                                                                      |
| **Set Play Mode**                | Change the default action (Play, Play Next, or Play Later)                                                                                               |
| **Toggle Play/Pause**            | Play or pause the current track                                                                                                                          |
| **Next Track**                   | Skip to the next track                                                                                                                                   |
| **Previous Track**               | Go back to the previous track                                                                                                                            |
| **Fast Forward 15 Seconds**      | Skip forward 15 seconds                                                                                                                                  |
| **Rewind 15 Seconds**            | Skip backward 15 seconds                                                                                                                                 |
| **Background Library Sync**      | Background sync of your music library                                                                                                                    |
| **Rebuild Music Cache**          | Rebuild the local library cache from scratch                                                                                                             |
| **Rebuild Artwork**              | Re-extract all album artwork without rebuilding the rest of the cache                                                                                    |

## Preferences

| Preference                         | Description                                                                                                                                                              |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Display Album Artwork**          | Extract and display album covers locally (~45 MB per 1,000 albums). Initial processing takes ~2.5 seconds per 1,000 albums. _(default: on)_                              |
| **Learn From Search History**      | Remembers which items you select for specific searches and automatically boosts them to the top of the list next time. _(default: on)_                                   |
| **Include Extended Library**       | Allow playlist-only songs to appear alongside your main library in global search results and Recently Added. Use the `--library` or `--extended` filters to override this per query. _(default: off)_ |
| **Play Album Tracks In Order**     | Automatically disables shuffle when you play an album so you hear the tracks in their original sequence. _(default: on)_                                                 |
| **Auto-Shuffle Playlists**         | Automatically enables shuffle when you play a playlist so you get a fresh mix every time. _(default: on)_                                                                |
| **Warn Before Clearing Queue**     | Requires DACP support through Home Sharing. Shows a confirmation dialog if playing a new item will overwrite any upcoming tracks. _(default: on)_                        |
| **Genius Client Access Token**     | Unlocks the 'Find Song by Lyrics' command. Get a free token from https://genius.com/api-clients by creating an app and copying the 'Client Access Token'.                |
| **Discogs Personal Access Token**  | Enables high-quality artist artwork. Get a free token at https://www.discogs.com/settings/developers. If left blank, the extension will fall back to using album covers. |
| **Enable Debug Actions & Logging** | Show debug actions and turn on logging. _(default: off)_                                                                                                                 |

### Background Library Sync

The Background Refresh toggle is the master switch for automatic syncing. When enabled, changes made in Music.app are reflected in Raycast instantly. When disabled, your cache remains static until you manually run the Rebuild Music Cache command.

### Menu Bar Player

Configured under the Menu Bar Player command's own preferences:

| Preference                              | Description                                                                       |
| --------------------------------------- | --------------------------------------------------------------------------------- |
| **Show Artist Name**                    | Include the artist name alongside the song title in the menu bar. _(default: on)_ |
| **Max Title Length (Built-in Display)** | Maximum characters in the menu bar title on a built-in display. _(default: 30)_   |
| **Max Title Length (External Display)** | Maximum characters in the menu bar title on an external monitor. _(default: 50)_  |
| **Hide When Idle**                      | Hide the menu bar icon when no track is playing. _(default: off)_                 |

## Storage

| Component     | Size                    | Notes                                                                            |
| ------------- | ----------------------- | -------------------------------------------------------------------------------- |
| Database      | ~4 MB per 10,000 songs  | Songs, albums, playlists + FTS search indexes                                    |
| Artwork cache | ~45 MB per 1,000 albums | 300px JPEG, ~44 KB per album. Skipped entirely when Display Album Artwork is off |

For a typical library (10,000 songs / 2,500 albums), expect roughly **~115 MB total** — artwork dominates. Disable Display Album Artwork to drop to ~4.5 MB.
