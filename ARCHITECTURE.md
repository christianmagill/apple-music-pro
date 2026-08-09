# Architecture

A map of the codebase: where things live, and how the big pieces fit together.

## Project Structure

```
apple-music-pro/
├── swift/
│   └── Sources/                          # Compiled Swift — search engine, sync engine, all DB writes
│       ├── SearchEngine.swift            # @raycast searchLibrary() / searchLibraryArtistsOnly() — main search entry
│       ├── FuzzyMatch.swift              # Token matcher (exact / prefix / Damerau-Levenshtein waterfall + suffix-variant gate)
│       ├── SearchScoring.swift           # Provenance scorer (precision/recall F0.5), boost calculations, metadata stripping
│       ├── SearchFilters.swift           # Typed inline filter grammar + parser (--albums, --4+, --plays:5-20, --sort:…)
│       ├── CreditNames.swift             # Credit-name materialization: credit strings → alias names (songs.creditNames / albums.memberNames)
│       ├── Models.swift                  # Data structs (SongData, AlbumData, PlaylistData, ArtistEntry)
│       ├── Schema.swift                  # Table/index DDL + schema version stamp (TS forces a rebuild on mismatch)
│       ├── SQLiteHelpers.swift           # DB open/exec/bind/column helpers + run() single-statement write wrapper
│       ├── Artwork.swift                 # Embedded album-art decode + downscale via ImageIO (no AppKit)
│       ├── FetchLibrary.swift            # Sync entry point: orchestrates full pull / delta apply into library.db + migrations
│       ├── DecodeDefaults.swift          # Null-tolerant Codable wrappers for JXA/AppleScript payloads (ghost tracks report missing values)
│       ├── FullPullIngest.swift          # Full-resync/rebuild path — ingests the batched JXA library pull
│       ├── DeltaApply.swift              # Self-hydrating delta writer — the targeted alternative to a full resync
│       ├── DatabaseOperations.swift      # ALL @raycast DB writers + user-curated table DDL/migrations; canonical_artists read-model
│       ├── MigrationOrchestrator.swift   # Runs the ordered migration chain on rebuild
│       ├── LibraryChangeListener.swift   # Persistent daemon for AMPLibraryAgent change notifications
│       ├── RebuildCoordination.swift     # Lock file + heartbeat for rebuild concurrency
│       ├── RunningApps.swift             # "Is Music.app running?" check without touching AppKit
│       └── StringError.swift             # extension String: Error
│
├── src/
│   ├── # ── View command entry points ──
│   ├── search-music.tsx                  # Primary library search (mounts UnifiedSearchView)
│   ├── browse-artists.tsx                # Artist → album → track drill-down (alias/roster aware)
│   ├── manage-relationships.tsx          # Dashboard: aliases / member rosters / affiliations / suggestions
│   ├── view-current-song.tsx             # Now-playing details + lyrics merged view
│   ├── view-favorite-albums.tsx          # Favorite albums grid (reads albums.isLoved)
│   ├── view-playlists.tsx                # Playlist browser with folder drill-down
│   ├── view-queue.tsx                    # DACP-backed queue viewer / mover
│   ├── view-recently-added.tsx           # Recently added songs filtered by time period
│   ├── set-play-mode.tsx                 # Play / Play Next / Play Later mode picker
│   ├── find-duplicates.tsx               # Duplicate-song + multi-version-album detection + consolidation
│   ├── find-song-by-lyrics.tsx           # Identify song from a lyric phrase (Genius + local match)
│   ├── menu-bar-player.tsx               # Menu-bar now-playing indicator
│   │
│   ├── # ── No-view command entry points ──
│   ├── background-library-sync.ts        # Background tick (10s) — listener health + state-file housekeeping
│   ├── rebuild-cache.ts                  # Manual full rebuild trigger
│   ├── rebuild-artwork.ts                # Manual artwork-only rebuild (disabledByDefault)
│   ├── toggle-play-pause.ts              # Playback control
│   ├── next-track.ts / previous-track.ts # Playback control
│   ├── rewind-15s.ts / fast-forward-15s.ts # Position adjustment (disabledByDefault)
│   │
│   ├── # ── React components ──
│   ├── components/
│   │   ├── ItemActions.tsx               # Shared Song / Album / Playlist / Artist action panels
│   │   ├── UnifiedSearchView.tsx         # Search UI: input, pagination, swift-search bridge
│   │   ├── UnifiedListItems.tsx          # Per-type list-item renderers (Song/Album/Playlist/Artist)
│   │   ├── CacheActions.tsx              # "Rebuild Music Cache" action wrapper
│   │   ├── CacheGate.tsx                 # Command shell: "no cache" empty state + ShortcutUpdateGate wrapper
│   │   ├── ShortcutUpdateGate.tsx        # Guards children when the bundled Shortcut is missing/outdated
│   │   ├── PlaylistPicker.tsx            # Modal playlist selector (Add to Playlist flow)
│   │   ├── RatingActions.tsx             # Shared RatingSubmenu + FavoriteAction
│   │   ├── ExportPlaylistForm.tsx        # "Export Song Results to Playlist" form (bulk-add heads-up above a size threshold)
│   │   └── CreateDuplicateSetView.tsx    # Manual multi-version album link group editor
│   │
│   ├── # ── Shared hooks ──
│   ├── hooks/
│   │   ├── useQueuedFlash.ts             # 2s "✓ Queued" confirmation-flash state (song/album/queue rows)
│   │   ├── useForcedSelection.ts         # Transient forced list selection for <List selectedItemId>
│   │   ├── useJobNotices.ts              # Mounts once per view command: surfaces finished worker-job toasts anywhere
│   │   └── useJobProgress.ts             # Live-progress toast while a one-shot worker job (export/replace/delete) runs
│   │
│   ├── # ── Domain folders (mix of UI + logic, grouped by feature) ──
│   ├── duplicates/                       # Find-Duplicates command internals
│   │   ├── FindDuplicatesView.tsx        # Top-level dashboard
│   │   ├── DuplicateSongsView.tsx        # Per-group drill-in for duplicate songs
│   │   ├── MultiVersionAlbumsView.tsx    # Per-group drill-in + transfer/remove actions
│   │   ├── ReplaceInPlaylistsFlow.tsx    # Shadow-recovery playlist substitution flow
│   │   ├── consolidation.ts              # Pure: rating/loved union logic
│   │   ├── playlist-index.ts             # loadFilteredPlaylistIndex helper
│   │   ├── unique-versions.ts            # Mark/restore "unique" overrides on multi-version detection
│   │   ├── explicit-tags.ts              # Shared explicit/clean content-rating accessory
│   │   └── compare-tracks-debug-log.tsx  # Duplicate-detection track comparison snapshots
│   │
│   ├── lyrics/                           # Pluggable lyrics providers + cache
│   │   ├── orchestrator.ts               # Provider waterfall + cache + sync parsing (entry point)
│   │   ├── provider.ts                   # LyricsProvider interface + core lyric types
│   │   ├── providers.ts                  # The provider registry (which providers are bundled)
│   │   ├── lrclib.ts                     # LRCLIB provider (synced + plain lyrics)
│   │   ├── ranking.ts                    # Candidate selection among crowd-sourced uploads for one track
│   │   ├── cache.ts                      # 90d-hit / 7d-miss persistent lyrics cache
│   │   ├── genius-search.ts              # Genius song-search helper (for find-by-lyrics)
│   │   └── debug-log.tsx                 # Per-provider lyric search trace snapshots
│   │
│   ├── artists/                          # Aliases / memberships / phantom artists / split profiles / roster suggestions
│   │   ├── ManageAliasesView.tsx         # Artist alias group editor (create / add / remove / merge)
│   │   ├── ManageMembershipsView.tsx     # Artist member-roster editor + AI suggestions
│   │   ├── ApproveRosterView.tsx         # Bulk-approve auto-detected collab rosters
│   │   ├── SplitArtistView.tsx           # Reassign album attributions across split-artist profiles
│   │   ├── PhantomRealMergePrompt.tsx    # Confirm-and-merge phantom artist into a real library artist
│   │   ├── ImportRelationshipsForm.tsx   # Restore artist relationships from a JSON backup
│   │   ├── CreatePhantomArtistForm.tsx   # "Create new (phantom) artist" form
│   │   ├── CreateSplitProfileForm.tsx    # Create a profile when splitting one artist into multiple
│   │   ├── RelationshipsArtistItem.tsx   # Artist row renderer for the relationships dashboard
│   │   ├── SuggestedRosterRow.tsx        # Suggested-roster row + approve / dismiss / remove actions
│   │   ├── SplitArtistDashboardRow.tsx   # Split-artist row for the relationships dashboard
│   │   ├── BackupActions.tsx             # Shared export / import / reveal-folder action section
│   │   ├── usePhantomRealDetection.ts    # Lazy "Duplicate Artist Found" prompt detection
│   │   ├── useAiRosterSuggestions.ts     # AI roster-suggestion lifecycle (request counter, toast, filters)
│   │   ├── artist-name-resolution.ts     # Multi-artist credit canonicalization for memberships/aliases
│   │   ├── suggested-rosters.ts          # Auto-detect collab-credit strings → roster suggestions
│   │   ├── ai-roster.ts                  # Fuzzy roster member dedup (fallback path)
│   │   ├── picker-sort.ts                # Exact-match-first comparator for relationship pickers
│   │   ├── picker-search.ts              # useDebouncedArtistSearch + shared picker plumbing
│   │   ├── roster-actions.ts             # toRosterSpecs + runRosterAction (shared approve/dismiss/remove)
│   │   └── name-utils.ts                 # dedupeNames helper
│   │
│   ├── sync/                             # Library rebuild / listener daemon / lock + stats / sync log
│   │   ├── listener.ts                   # Listener-daemon spawn + preference / nag management
│   │   ├── rebuild-lock.ts               # File-based lock + stale detection for rebuilds
│   │   ├── rebuild-stats.ts              # Timing / track-count formatting for rebuild output
│   │   ├── log.ts                        # Diagnostic file logger (sync.log) for the rebuild pipeline
│   │   ├── check.ts                      # Cache DB schema-version check
│   │   └── perf-tracking.ts              # Node-process CPU / memory sampling around rebuild + sync calls
│   │
│   ├── queue/                            # View Queue + queueing Shortcut + DACP client
│   │   ├── operations.ts                 # Play-next / play-later via the bundled Shortcut (batched)
│   │   ├── row-ids.ts                    # Stable row-id reconciliation for View Queue
│   │   ├── play-warning.ts               # Confirm play-clears-queue dialog
│   │   ├── play-next-later-state.ts      # Shortcut install / update alert helpers
│   │   ├── useQueueState.ts              # View Queue polling + reconciliation + move pipeline
│   │   ├── useQueueDrainProgress.ts      # Live "Queueing… N tracks" toast while the detached drainer runs
│   │   ├── useShortcutInstalled.ts       # Reactive check for the bundled queueing Shortcut
│   │   ├── useCloudArtwork.ts            # iTunes Search API artwork fallback for cloud tracks
│   │   ├── useTrackArtwork.ts            # Track artwork resolution: local album art or cloud lookup
│   │   ├── QueueTrackItem.tsx            # Queue-row renderer + per-row action panel
│   │   ├── CreateQueuePlaylistForm.tsx   # "Export Queue to Playlist" form
│   │   ├── LibraryTrackActions.tsx       # Rate + Favorite for tracks without persistent IDs (queue items)
│   │   └── dacp/                         # DACP protocol client (Music.app remote control)
│   │       ├── client.ts                 # HTTP client: discover, login, queue read/move/remove/clear
│   │       ├── parser.ts                 # DAAP binary TLV parser with tag-type registry
│   │       ├── content-codes.ts          # 202+ known DAAP tag types
│   │       └── types.ts                  # QueueTrack, QueueState, DacpSession, NowPlaying
│   │
│   ├── # ── Library code ──
│   ├── lib/
│   │   ├── types.ts                      # ALL shared types (row types, search types, Preferences)
│   │   ├── format.ts                     # Display formatting (single source): formatDuration / ratingAccessory / pluralize / formatDateAdded
│   │   ├── user-errors.ts                # User-facing error copy (e.g. Music-closed mapper w/ Open Music action)
│   │   ├── filter-syntax.ts              # TS mirror of the inline-filter token shapes (mid-typing detection)
│   │   ├── album-actions.ts              # Album favorite toggle across Music.app + local DB
│   │   ├── playlist-naming.ts            # Reserved-name guard for the queue scratch playlist
│   │   ├── db/                           # DB layer — Swift owns writes; TS only reads via executeSQL
│   │   │   ├── index.ts                  # Barrel re-export
│   │   │   ├── paths.ts                  # library.db path + cacheExists helpers
│   │   │   ├── reads.ts                  # executeSQL row/list readers
│   │   │   ├── writes.ts                 # Swift-bridge write wrappers
│   │   │   ├── sql-helpers.ts            # escapeSQL + alias-aware SELECT fragment builders
│   │   │   └── parsers.ts                # Row field parsers (e.g. playlist trackIds)
│   │   ├── swift-search.ts               # Wraps the Swift search bridge → swiftSearch / swiftSearchArtists / swiftListArtists
│   │   ├── applescript/                  # Music.app JXA control, split by concern
│   │   │   ├── index.ts                  # Barrel re-export
│   │   │   ├── core.ts                   # Shared osascript runner
│   │   │   ├── playback.ts               # Transport (play / pause / next / seek)
│   │   │   ├── library.ts                # Track lookup + rating / favorite writes
│   │   │   ├── playlists.ts              # Playlist manipulation
│   │   │   └── queue.ts                  # Queue / now-playing helpers
│   │   ├── worker/                       # Detached worker coordination (see "Detached Worker" below)
│   │   │   ├── jobs.ts                   # Durable job store: JSON job files + status-in-filename lifecycle
│   │   │   ├── tasks.ts                  # Task registry: dispatches a claimed job to its handler
│   │   │   ├── spawn.ts                  # Detached runner spawn + queue-drain sentinel
│   │   │   ├── queue-buffer.ts           # Durable append buffer for streaming queue adds
│   │   │   ├── heartbeat.ts              # Shared primitives for durable coordination files
│   │   │   ├── lock.ts                   # Generalized per-key heartbeat lock
│   │   │   ├── notices.tsx               # View-side surfacing of finished worker jobs
│   │   │   ├── notice-format.ts          # Pure aggregation: batch of finished jobs → one toast
│   │   │   └── log.ts                    # Worker logging via the debugMode-gated sync logger
│   │   ├── artwork.ts                    # Album / playlist / artist artwork hooks (Discogs fallback)
│   │   ├── favorites.ts                  # DB reader for favorited albums (isLoved)
│   │   ├── catalog-links.ts              # Apple Music / song.link URL builders
│   │   ├── share.tsx                     # Share action panel (Apple Music, copy metadata)
│   │   ├── play-mode.tsx                 # usePlayMode hook + list/grid dropdowns
│   │   ├── debug-log.tsx                 # Search-result debug snapshot actions (debugMode-gated)
│   │   ├── log-window.ts                 # In-memory pre/post-action log buffer
│   │   ├── shared-components.tsx         # TrackList / SongDetailView / getAlbumTracks
│   │   └── title-normalize.ts            # Variant-suffix / featured-artist / unicode-fold normalizers
│
├── assets/
│   ├── Raycast Apple Music Pro (v2).shortcut    # Current bundled Shortcut for Play Next/Later queueing
│   ├── Raycast Apple Music Pro (v1).shortcut    # Previous Shortcut revision (kept for update detection)
│   ├── runner.mjs                        # Detached worker process: one-shot jobs + streaming queue drainer
│   ├── library-gate.mjs                  # Pre-rebuild gate: snapshot-diff Music.app vs library.db, full-or-delta decision
│   ├── gate-reads.jxa.js                 # Shared JXA reader (gate checks + full library pull)
│   └── icon.png                          # Extension icon
│
├── scripts/
│   └── guard-publish.js                  # Publish guard: refuses `npm run publish` off a clean main
│
├── tests/                                # Vitest suites (npm run test:ts); Swift tests live in swift/ (npm run test:swift)
├── metadata/                             # Raycast Store screenshots
├── README.md                             # User-facing README
├── CHANGELOG.md                          # Release changelog (Raycast Store format)
├── LICENSE                               # MIT
└── package.json                          # Commands, preferences, dependencies
```

## Search Pipeline (Swift-native)

All search scoring runs in compiled Swift via the Raycast bridge:

1. **React** detects keystroke → calls `searchLibrary()` via the Swift bridge
2. **Swift** parses any inline `--` filters (`SearchFilters.swift`), then runs a 2-tier candidate fetch (FTS5 prefix + bigram-density fallback)
3. **Swift** scores each candidate with the provenance model (precision/recall F0.5 over the item's fields)
4. **Swift** applies boosts (play count, recency, favorites, rating, date added, playlist type, single-track penalty, query-selection history)
5. **Swift** merges, sorts, trims below the relative cutoff, paginates → returns top N as JSON
6. **React** renders results via `UnifiedListItems`

Key files: `SearchEngine.swift`, `FuzzyMatch.swift`, `SearchScoring.swift`, `SearchFilters.swift`.

## Swift Bridge

All Swift→TS bridge functions are decorated `@raycast`. Major categories:

- **Library sync**: `fetchLibrary(...)`, `runLibraryListener(...)` (persistent daemon + supervisor)
- **Search**: `searchLibrary(...)`, `searchLibraryArtistsOnly(...)`, `recordSelection(...)`
- **Field updates**: `updateSongField(...)`, `updateAlbumField(...)`, `updatePlaylistTrackIds(...)`, `syncAlbumFavorites(...)`
- **Aliases**: `createAliasGroup`, `addArtistToAlias`, `removeArtistFromAlias`, `setDisplayName`, `dissolveAlias`, `mergeAliases`
- **Memberships / phantoms**: `createPhantomArtist`, `addMembership`, `removeMembership`, `mergePhantomIntoReal`, `suppressPhantomMerge`
- **Album linking**: `createManualAlbumLinkGroup`, `addAlbumToManualLinkGroup`, `removeAlbumFromManualLinkGroup`
- **Split attribution**: `createSplitProfile`, `moveAlbumToProfile`, `revertAlbumAttribution`
- **Roster suggestions**: `approveRosterSuggestion`, `approveRosterSuggestionsBulk`, `dismissRosterSuggestion`, `excludeRosterSuggestionMember`
- **Backup / restore**: relationship backup JSON written daily by `fetchLibrary`; restore via `ImportRelationshipsForm.tsx`

**Invariant:** Swift owns all DB writes. TypeScript only reads, via `executeSQL`.

## Library Sync

A persistent Swift listener subprocess (`LibraryChangeListener.swift`) subscribes to `com.apple.AMPLibraryAgent.libraryChanged` and drives syncs reactively. When a real change notification fires, a gate script (`assets/library-gate.mjs`) snapshot-diffs Music.app against `library.db` and decides between a targeted delta apply (`DeltaApply.swift`) and a full resync (`FullPullIngest.swift`). The library is read from Music.app itself via batched JXA/AppleScript bulk pulls (`assets/gate-reads.jxa.js`) — no iTunesLibrary framework involved.

A 10s TS background tick (`background-library-sync.ts`) runs alongside for health checks, state-file housekeeping, and the schema-mismatch force-rebuild fallback. Rebuild concurrency is arbitrated by `RebuildCoordination.swift` (lock file + heartbeat).

## DACP Queue Management

Direct HTTP communication with Music.app's DACP server for queue operations (view, reorder, remove, clear). Uses `dns-sd` for discovery and HSGID for auth (no pairing). All DACP code lives in `src/queue/dacp/` (TS-only — not in Swift).

## Detached Worker

Long-running library mutations (playlist export, replace-in-playlists, album delete, and the Play Next/Later queue drainer) run in a detached Node process (`assets/runner.mjs`) that survives Raycast closing the extension. Coordination is durable and file-based: job descriptors move through a status-in-filename lifecycle (`src/lib/worker/jobs.ts`), heartbeat locks prevent double-spawns, and finished jobs surface as toasts in whatever view the user opens next (`useJobNotices`). Queue adds are a stream, not a one-shot job — the user keeps adding while a single drainer empties a durable append buffer (`queue-buffer.ts`).

## Lyrics

Providers are pluggable: each lives in its own file exporting a `LyricsProvider`, and `src/lyrics/providers.ts` lists what's bundled — the orchestrator loops over the registry without naming providers. The bundled provider is LRCLIB (synced + plain lyrics); `ranking.ts` picks the best candidate among its crowd-sourced uploads. Results sit in a persistent cache (90-day hit / 7-day miss TTL). Time-synced lyrics (LRC) are matched line-by-line in `view-current-song.tsx` against the playback position from AppleScript.
