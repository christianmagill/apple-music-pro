import { getPreferenceValues, Grid, Icon, List, LocalStorage } from "@raycast/api";
import { useEffect, useRef, useState } from "react";
import { useShortcutInstalled } from "../queue/useShortcutInstalled";
import type { Preferences } from "./types";

export const PLAY_MODE_KEY = "play-mode";

export type PlayMode = "play" | "play-next" | "play-later";

const debug = () => getPreferenceValues<Preferences>().debugMode;

export function usePlayMode(): [PlayMode, (mode: PlayMode) => void] {
  const [mode, setModeState] = useState<PlayMode>("play");
  const loaded = useRef(false);
  const installed = useShortcutInstalled();
  // Raycast V2 dropdowns fire a spurious onChange with the OLD value right after the
  // controlled `value` prop changes. When we programmatically update state (e.g. from
  // LocalStorage load), we record the OLD value here and swallow the next setMode call
  // that matches it. User-initiated changes report a NEW value and pass through.
  const expectedSpurious = useRef<PlayMode | null>(null);

  useEffect(() => {
    LocalStorage.getItem<string>(PLAY_MODE_KEY).then((stored) => {
      if (debug()) console.log(`[PlayMode] loaded from storage: ${JSON.stringify(stored)}`);
      if (stored === "play" || stored === "play-next" || stored === "play-later") {
        if (stored !== "play") {
          // Initial state was "play"; about to change → expect spurious onChange("play")
          expectedSpurious.current = "play";
        }
        setModeState(stored);
      }
      loaded.current = true;
    });
  }, []);

  function setMode(newMode: PlayMode) {
    if (!loaded.current) {
      if (debug()) console.log(`[PlayMode] ignored setMode(${newMode}) before storage loaded`);
      return;
    }
    if (expectedSpurious.current === newMode) {
      if (debug()) console.log(`[PlayMode] swallowed spurious onChange(${newMode}) reporting pre-load value`);
      expectedSpurious.current = null;
      return;
    }
    expectedSpurious.current = null;
    if (debug()) console.log(`[PlayMode] setMode(${newMode}) — persisting`);
    setModeState(newMode);
    LocalStorage.setItem(PLAY_MODE_KEY, newMode);
  }

  // Force "play" when the queueing Shortcut isn't installed — Play Next / Play Later
  // aren't usable, so the effective mode must fall back. The persisted value is
  // preserved so the user's preference returns automatically once they install.
  // During the brief "loading" state we trust the persisted mode (optimistic).
  const effectiveMode: PlayMode = installed === "not-installed" ? "play" : mode;
  return [effectiveMode, setMode];
}

export function ListPlayModeDropdown({ mode, onChange }: { mode: PlayMode; onChange: (mode: PlayMode) => void }) {
  const installed = useShortcutInstalled();
  if (installed === "not-installed") return null;
  return (
    <List.Dropdown tooltip="Default Action" value={mode} onChange={(val) => onChange(val as PlayMode)}>
      <List.Dropdown.Item title="Play" value="play" icon={Icon.Play} />
      <List.Dropdown.Item title="Play Next" value="play-next" icon={Icon.Forward} />
      <List.Dropdown.Item title="Play Later" value="play-later" icon={Icon.Clock} />
    </List.Dropdown>
  );
}

export function GridPlayModeDropdown({ mode, onChange }: { mode: PlayMode; onChange: (mode: PlayMode) => void }) {
  const installed = useShortcutInstalled();
  if (installed === "not-installed") return null;
  return (
    <Grid.Dropdown tooltip="Default Action" value={mode} onChange={(val) => onChange(val as PlayMode)}>
      <Grid.Dropdown.Item title="Play" value="play" icon={Icon.Play} />
      <Grid.Dropdown.Item title="Play Next" value="play-next" icon={Icon.Forward} />
      <Grid.Dropdown.Item title="Play Later" value="play-later" icon={Icon.Clock} />
    </Grid.Dropdown>
  );
}
