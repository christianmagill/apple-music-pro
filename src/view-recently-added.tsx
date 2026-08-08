import { List } from "@raycast/api";
import { useJobNotices } from "./hooks/useJobNotices";
import { usePromise } from "@raycast/utils";
import { useState } from "react";
import { getRecentlyAddedSongs } from "./lib/db";
import { usePlayMode } from "./lib/play-mode";
import { UnifiedSongItem } from "./components/UnifiedListItems";
import { useShortcutInstalled } from "./queue/useShortcutInstalled";

type Range = "7" | "30" | "90" | "all";

const RESULT_LIMIT = 500;

function DateRangeDropdown({ value, onChange }: { value: Range; onChange: (r: Range) => void }) {
  return (
    <List.Dropdown tooltip="Time Range" value={value} onChange={(v) => onChange(v as Range)}>
      <List.Dropdown.Item title="Last 7 Days" value="7" />
      <List.Dropdown.Item title="Last 30 Days" value="30" />
      <List.Dropdown.Item title="Last 90 Days" value="90" />
      <List.Dropdown.Item title="All Time" value="all" />
    </List.Dropdown>
  );
}

export default function ViewRecentlyAdded() {
  useJobNotices();
  const [range, setRange] = useState<Range>("30");
  const [mode] = usePlayMode();
  const shortcutInstalled = useShortcutInstalled();
  const { data: tracks, isLoading } = usePromise(
    async (r: Range) => getRecentlyAddedSongs(r === "all" ? null : Number(r), RESULT_LIMIT),
    [range],
  );

  return (
    <List
      isLoading={isLoading}
      navigationTitle="Recently Added"
      searchBarAccessory={<DateRangeDropdown value={range} onChange={setRange} />}
    >
      {(tracks ?? []).map((song) => (
        <UnifiedSongItem key={song.id} song={song} mode={mode} shortcutInstalled={shortcutInstalled} />
      ))}
      {!isLoading && (tracks ?? []).length === 0 && (
        <List.EmptyView
          title="No tracks added in this range"
          description="Try expanding the time range or rebuild the music cache to pick up recent additions."
        />
      )}
    </List>
  );
}
