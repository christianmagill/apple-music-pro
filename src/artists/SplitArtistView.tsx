import {
  Action,
  ActionPanel,
  Alert,
  Color,
  Icon,
  List,
  Toast,
  confirmAlert,
  showToast,
  useNavigation,
} from "@raycast/api";
import { useSQL } from "@raycast/utils";
import { pluralize } from "../lib/format";
import { useMemo, useState } from "react";
import {
  escapeSQL,
  getLibraryDbPath,
  moveAlbumToProfileInDb,
  removeSplitProfileInDb,
  revertAlbumAttributionInDb,
} from "../lib/db";
import { CreateSplitProfileForm } from "./CreateSplitProfileForm";

// Workspace UI for the Split Artist feature. Shows every album whose
// iTunes credit string matches `sourceArtistName`, grouped into sections
// by current attribution: the source artist on top, then one section per
// phantom profile that's received an album from this source, then a
// "Create New" section at the bottom. Albums move between sections via
// per-row actions ("Move to..." submenu, plus ⌘↑/↓ adjacent and
// ⌘⇧↑/↓ extremes). The same view drives both "Split into Multiple
// Artists" (initial create) and "Manage Album Attribution" (ongoing
// management) entry points — the action label is the only difference.
//
// Empty session profiles: profiles the user created in this workspace
// session but haven't yet moved any albums into. We track them in
// React state (`sessionProfileIds`) so they appear as empty sections
// while the workspace is open. On pop, those orphan phantoms become
// invisible (no read path surfaces a phantom with zero memberships
// AND zero attributions) and get GC'd by the next rebuild's
// cleanupOrphanPhantoms pass.

const CREATE_NEW_ROW_ID = "__create_new_profile__";
const EMPTY_PLACEHOLDER_PREFIX = "__empty__:";

type WorkspaceAlbum = {
  id: string;
  title: string;
  artist: string;
  currentArtistId: string;
};

type DbProfileRow = {
  phantomId: string;
  name: string;
  albumCount: number;
};

const dbPath = getLibraryDbPath();

export function SplitArtistView({
  sourceArtistName,
  focusAlbumId,
}: {
  sourceArtistName: string;
  focusAlbumId?: string;
}) {
  const { push } = useNavigation();
  const [sessionProfileIds, setSessionProfileIds] = useState<string[]>([]);
  const [selectedItemId, setSelectedItemId] = useState<string | undefined>(focusAlbumId);

  // Derive the source artistId via the first un-attributed album of this
  // name. If every album has been attributed to phantoms (effectively
  // "renamed" the source), this returns empty and the source section
  // renders empty — still functional, just visually unrooted.
  const sourceIdQ = useSQL<{ artistId: string }>(
    dbPath,
    `SELECT artistId FROM albums
       WHERE artist = '${escapeSQL(sourceArtistName)}'
         AND id NOT IN (SELECT album_id FROM manual_album_attributions)
       LIMIT 1`,
  );
  const sourceArtistId = sourceIdQ.data?.[0]?.artistId ?? "";

  const albumsQ = useSQL<WorkspaceAlbum>(
    dbPath,
    `SELECT id, title, artist, artistId AS currentArtistId
       FROM albums
       WHERE artist = '${escapeSQL(sourceArtistName)}'
       ORDER BY title COLLATE NOCASE`,
  );

  // Profiles populated via this source's albums. Phantoms outside this set
  // (member-roster phantoms, splits from other source artists) are excluded.
  const profilesQ = useSQL<DbProfileRow>(
    dbPath,
    `SELECT pa.id AS phantomId, pa.name AS name, COUNT(maa.album_id) AS albumCount
       FROM phantom_artists pa
       JOIN manual_album_attributions maa ON maa.target_artist_id = pa.id
       JOIN albums a ON a.id = maa.album_id
       WHERE a.artist = '${escapeSQL(sourceArtistName)}'
       GROUP BY pa.id, pa.name
       ORDER BY pa.name COLLATE NOCASE`,
  );

  // Empty session profiles: created during this workspace but unused.
  // Looked up by phantom_artists.id with a 0-attribution filter so the
  // names render correctly.
  const sessionProfilesQ = useSQL<{ phantomId: string; name: string }>(
    dbPath,
    sessionProfileIds.length === 0
      ? `SELECT '' AS phantomId, '' AS name WHERE 0`
      : `SELECT pa.id AS phantomId, pa.name AS name
           FROM phantom_artists pa
           WHERE pa.id IN (${sessionProfileIds.map((id) => `'${escapeSQL(id)}'`).join(",")})
             AND pa.id NOT IN (
               SELECT DISTINCT target_artist_id FROM manual_album_attributions
                 WHERE album_id IN (SELECT id FROM albums WHERE artist = '${escapeSQL(sourceArtistName)}')
             )`,
  );

  const isLoading = sourceIdQ.isLoading || albumsQ.isLoading || profilesQ.isLoading || sessionProfilesQ.isLoading;
  if (albumsQ.permissionView) return albumsQ.permissionView;

  const albums = albumsQ.data ?? [];
  const dbProfiles = profilesQ.data ?? [];
  const sessionEmpty = sessionProfilesQ.data ?? [];
  const allProfiles = useMemo(() => {
    // Order: db profiles (alphabetical from SQL) followed by session-empty
    // ones (whatever order phantom_artists rows came back in). Dedup'd by
    // id — once an empty session profile receives its first album, it
    // transitions from sessionEmpty into dbProfiles and we drop the dup.
    const seen = new Set(dbProfiles.map((p) => p.phantomId));
    const empties = sessionEmpty
      .filter((p) => p.phantomId && !seen.has(p.phantomId))
      .map((p) => ({ phantomId: p.phantomId, name: p.name, albumCount: 0 }));
    return [...dbProfiles, ...empties];
  }, [dbProfiles, sessionEmpty]);

  // Section index 0 is the source; 1..N are profiles; the trailing
  // "Create New" entry is NOT a real section (it can't receive albums).
  const sectionTargets = useMemo(
    () => [
      { kind: "source" as const, id: sourceArtistId, name: sourceArtistName },
      ...allProfiles.map((p) => ({ kind: "profile" as const, id: p.phantomId, name: p.name })),
    ],
    [sourceArtistId, sourceArtistName, allProfiles],
  );

  function sectionIndexFor(album: WorkspaceAlbum): number {
    const idx = sectionTargets.findIndex((t) => t.id === album.currentArtistId);
    // currentArtistId out of sync with the workspace's known sections can
    // happen briefly after a mutation before the SQL revalidates. Treat
    // unknowns as source-section albums so they at least render.
    return idx >= 0 ? idx : 0;
  }

  function revalidate() {
    sourceIdQ.revalidate();
    albumsQ.revalidate();
    profilesQ.revalidate();
    sessionProfilesQ.revalidate();
  }

  async function moveTo(album: WorkspaceAlbum, targetIdx: number) {
    const target = sectionTargets[targetIdx];
    if (!target) return;
    if (target.id === album.currentArtistId) return; // already there
    try {
      if (target.kind === "source") {
        await revertAlbumAttributionInDb(album.id);
        await showToast({ style: Toast.Style.Success, title: `Moved to ${target.name}` });
      } else {
        await moveAlbumToProfileInDb(album.id, target.id);
        await showToast({ style: Toast.Style.Success, title: `Moved to ${target.name}` });
      }
      setSelectedItemId(album.id);
      revalidate();
    } catch (e) {
      await showToast({ style: Toast.Style.Failure, title: "Couldn't Move Album", message: String(e) });
    }
  }

  async function removeProfile(phantomId: string, name: string) {
    const confirmed = await confirmAlert({
      title: `Remove "${name}"?`,
      message:
        "Any albums currently attributed to this profile will revert to the primary artist. The profile itself will be deleted.",
      primaryAction: { title: "Remove Profile", style: Alert.ActionStyle.Destructive },
    });
    if (!confirmed) return;
    try {
      const { phantomKept } = await removeSplitProfileInDb(phantomId);
      setSessionProfileIds((ids) => ids.filter((id) => id !== phantomId));
      await showToast({
        style: Toast.Style.Success,
        title: phantomKept ? "Attribution removed (profile kept for memberships)" : "Profile removed",
      });
      revalidate();
    } catch (e) {
      await showToast({ style: Toast.Style.Failure, title: "Couldn't Remove Profile", message: String(e) });
    }
  }

  function openCreateForm(moveAlbumId?: string) {
    push(
      <CreateSplitProfileForm
        sourceArtistName={sourceArtistName}
        existingNames={allProfiles.map((p) => p.name)}
        moveAlbumId={moveAlbumId}
        onComplete={(phantomId) => {
          setSessionProfileIds((ids) => (ids.includes(phantomId) ? ids : [...ids, phantomId]));
          if (moveAlbumId) setSelectedItemId(moveAlbumId);
          revalidate();
        }}
      />,
    );
  }

  // Renderable section list with their albums grouped.
  const sections = useMemo(() => {
    const buckets: WorkspaceAlbum[][] = sectionTargets.map(() => []);
    for (const album of albums) {
      buckets[sectionIndexFor(album)].push(album);
    }
    return sectionTargets.map((target, idx) => ({ target, idx, albums: buckets[idx] }));
  }, [sectionTargets, albums]);

  const hasAttributions = dbProfiles.length > 0;
  const navTitle = hasAttributions ? `Manage Album Attribution — ${sourceArtistName}` : `Split — ${sourceArtistName}`;

  return (
    <List
      navigationTitle={navTitle}
      isLoading={isLoading}
      selectedItemId={selectedItemId}
      onSelectionChange={(id) => {
        if (id) setSelectedItemId(id);
      }}
      searchBarPlaceholder={`Filter ${sourceArtistName} albums...`}
    >
      {sections.map(({ target, idx, albums: secAlbums }) => {
        const isProfile = target.kind === "profile";
        const sectionTitle = isProfile ? target.name : target.name;
        const sectionSubtitle = isProfile ? pluralize(secAlbums.length, "album") : undefined;
        return (
          <List.Section key={target.id} title={sectionTitle} subtitle={sectionSubtitle}>
            {secAlbums.map((album) => (
              <List.Item
                key={album.id}
                id={album.id}
                title={album.title}
                icon={Icon.Cd}
                actions={
                  <ActionPanel>
                    <ActionPanel.Submenu title="Move to…" icon={Icon.ArrowRight}>
                      {sectionTargets.map((t, tIdx) =>
                        t.id === album.currentArtistId ? null : (
                          <Action
                            key={t.id}
                            title={t.kind === "source" ? `${t.name} (Primary)` : t.name}
                            icon={t.kind === "source" ? Icon.Person : Icon.PersonCircle}
                            onAction={() => moveTo(album, tIdx)}
                          />
                        ),
                      )}
                      <Action
                        title="Create New Profile…"
                        icon={Icon.PlusCircle}
                        onAction={() => openCreateForm(album.id)}
                      />
                    </ActionPanel.Submenu>
                    <Action
                      title="Move to Previous Section"
                      icon={Icon.ArrowUp}
                      shortcut={{ modifiers: ["cmd"], key: "arrowUp" }}
                      onAction={() => moveTo(album, Math.max(0, idx - 1))}
                    />
                    <Action
                      title="Move to Next Section"
                      icon={Icon.ArrowDown}
                      shortcut={{ modifiers: ["cmd"], key: "arrowDown" }}
                      onAction={() => moveTo(album, Math.min(sectionTargets.length - 1, idx + 1))}
                    />
                    <Action
                      title="Move to Top Section"
                      icon={Icon.ChevronUp}
                      shortcut={{ modifiers: ["cmd", "shift"], key: "arrowUp" }}
                      onAction={() => moveTo(album, 0)}
                    />
                    <Action
                      title="Move to Bottom Section"
                      icon={Icon.ChevronDown}
                      shortcut={{ modifiers: ["cmd", "shift"], key: "arrowDown" }}
                      onAction={() => moveTo(album, sectionTargets.length - 1)}
                    />
                    {isProfile && (
                      <Action
                        title="Remove Profile"
                        icon={Icon.Trash}
                        style={Action.Style.Destructive}
                        shortcut={{ modifiers: ["ctrl"], key: "x" }}
                        onAction={() => removeProfile(target.id, target.name)}
                      />
                    )}
                  </ActionPanel>
                }
              />
            ))}
            {isProfile && secAlbums.length === 0 && (
              <List.Item
                id={`${EMPTY_PLACEHOLDER_PREFIX}${target.id}`}
                title="(no albums attributed)"
                icon={{ source: Icon.Minus, tintColor: Color.SecondaryText }}
                actions={
                  <ActionPanel>
                    <Action
                      title="Remove Profile"
                      icon={Icon.Trash}
                      style={Action.Style.Destructive}
                      onAction={() => removeProfile(target.id, target.name)}
                    />
                  </ActionPanel>
                }
              />
            )}
          </List.Section>
        );
      })}
      <List.Section title="Create New">
        <List.Item
          id={CREATE_NEW_ROW_ID}
          title="Create New Artist Profile"
          icon={Icon.PlusCircle}
          actions={
            <ActionPanel>
              <Action title="Create New Profile…" icon={Icon.PlusCircle} onAction={() => openCreateForm(undefined)} />
            </ActionPanel>
          }
        />
      </List.Section>
    </List>
  );
}
