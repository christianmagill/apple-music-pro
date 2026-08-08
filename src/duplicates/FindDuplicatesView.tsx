import { Action, ActionPanel, Color, Icon, List, useNavigation } from "@raycast/api";
import { usePromise } from "@raycast/utils";
import { getMultiVersionAlbums, type MultiVersionAlbumGroup } from "../lib/db";
import { getUniqueVersions } from "./unique-versions";
import { pluralize } from "../lib/format";
import { CreateDuplicateSetView } from "../components/CreateDuplicateSetView";
import { MultiVersionAlbumsView } from "./MultiVersionAlbumsView";
import { getAlbumArtworkUrl } from "../lib/artwork";

// One multi-version album group row, shared by the active "Duplicate Albums"
// section and the "Resolved" section — they differ only in the accessory tags
// (active leads with the variant count; resolved shows only the marked-unique
// summary). Everything else (title/subtitle/artwork + View Variants / Edit
// Duplicate Set actions) is identical.
function AlbumGroupItem({
  group,
  excluded,
  variant,
  onMutated,
}: {
  group: MultiVersionAlbumGroup;
  excluded: Set<string>;
  variant: "active" | "resolved";
  onMutated: () => void;
}) {
  const { push } = useNavigation();
  const sample = group.albums[0];
  const activeCount = group.albums.filter((a) => !excluded.has(a.id)).length;
  const markedCount = group.albums.length - activeCount;

  const accessories: List.Item.Accessory[] = [];
  if (variant === "active") {
    accessories.push({ tag: { value: `${activeCount} variants`, color: Color.Orange } });
    if (markedCount > 0) {
      accessories.push({ tag: { value: `${markedCount} marked unique`, color: Color.Purple } });
    }
  } else {
    accessories.push({
      tag: {
        value: activeCount === 0 ? `All ${markedCount} marked unique` : `${markedCount} marked unique`,
        color: Color.Purple,
      },
    });
  }
  if (group.isManual) {
    accessories.unshift({ tag: { value: "Custom Set", color: Color.Blue } });
  }

  return (
    <List.Item
      key={`${variant}-${group.key}`}
      title={sample.title}
      subtitle={sample.artist}
      icon={(() => {
        const u = getAlbumArtworkUrl(sample.id);
        return u ? { source: u } : Icon.Cd;
      })()}
      accessories={accessories}
      actions={
        <ActionPanel>
          <Action
            title="View Variants"
            icon={Icon.MagnifyingGlass}
            onAction={() => push(<MultiVersionAlbumsView group={group} onMutated={onMutated} />)}
          />
          {group.isManual && group.manualGroupId && (
            <Action
              title="Edit Duplicate Set"
              icon={Icon.Pencil}
              shortcut={{ modifiers: ["cmd"], key: "e" }}
              onAction={() =>
                push(<CreateDuplicateSetView initialGroupId={group.manualGroupId} onMutated={onMutated} />)
              }
            />
          )}
        </ActionPanel>
      }
    />
  );
}

export function FindDuplicatesView() {
  const { isLoading, data, revalidate } = usePromise(async () => {
    const [albumGroups, excluded] = await Promise.all([getMultiVersionAlbums(), getUniqueVersions()]);
    return { albumGroups, excluded };
  });

  const albumGroups = data?.albumGroups ?? [];
  const excluded = data?.excluded ?? new Set<string>();

  // A group with fewer than 2 unmarked variants is no longer an active
  // duplicate set — drop it into the Resolved section so the top of the
  // list stays focused on what still needs attention. Groups stay
  // discoverable (so the user can re-enter and restore) instead of
  // disappearing entirely.
  const activeAlbumGroups = albumGroups.filter((g) => g.albums.filter((a) => !excluded.has(a.id)).length >= 2);
  const resolvedAlbumGroups = albumGroups.filter((g) => g.albums.filter((a) => !excluded.has(a.id)).length < 2);

  return (
    <List isLoading={isLoading} searchBarPlaceholder="Filter duplicate albums…" navigationTitle="Duplicate Albums">
      {/* Section is unconditional so the "Create Custom Duplicate Set" row is
          always reachable, even from a clean library with zero auto-detected
          groups. */}
      <List.Section
        title="Duplicate Albums"
        subtitle={activeAlbumGroups.length > 0 ? `${activeAlbumGroups.length} sets` : undefined}
      >
        {activeAlbumGroups.map((group) => (
          <AlbumGroupItem key={group.key} group={group} excluded={excluded} variant="active" onMutated={revalidate} />
        ))}
        <List.Item
          key="create-custom-set"
          title="Create Custom Duplicate Set"
          icon={Icon.Plus}
          actions={
            <ActionPanel>
              <Action.Push
                title="Create Custom Duplicate Set"
                icon={Icon.Plus}
                target={<CreateDuplicateSetView onMutated={revalidate} />}
              />
            </ActionPanel>
          }
        />
      </List.Section>

      {resolvedAlbumGroups.length > 0 && (
        <List.Section title="Resolved" subtitle={pluralize(resolvedAlbumGroups.length, "set")}>
          {resolvedAlbumGroups.map((group) => (
            <AlbumGroupItem
              key={group.key}
              group={group}
              excluded={excluded}
              variant="resolved"
              onMutated={revalidate}
            />
          ))}
        </List.Section>
      )}
    </List>
  );
}
