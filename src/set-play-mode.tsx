import { Action, ActionPanel, closeMainWindow, Icon, List, LocalStorage, showToast, Toast } from "@raycast/api";
import { useJobNotices } from "./hooks/useJobNotices";
import { PLAY_MODE_KEY, PlayMode } from "./lib/play-mode";
import { useShortcutInstalled } from "./queue/useShortcutInstalled";
import { ShortcutUpdateGate } from "./components/ShortcutUpdateGate";
import { showInstallAlert } from "./queue/play-next-later-state";

const modes: { value: PlayMode; title: string; icon: Icon }[] = [
  { value: "play", title: "Play", icon: Icon.Play },
  { value: "play-next", title: "Play Next", icon: Icon.Forward },
  { value: "play-later", title: "Play Later", icon: Icon.Clock },
];

export default function SetPlayMode() {
  useJobNotices();
  return (
    <ShortcutUpdateGate>
      <SetPlayModeInner />
    </ShortcutUpdateGate>
  );
}

function SetPlayModeInner() {
  const installed = useShortcutInstalled();
  const visibleModes = installed === "not-installed" ? modes.filter((m) => m.value === "play") : modes;

  return (
    <List searchBarPlaceholder="Select default play mode...">
      {visibleModes.map((m) => (
        <List.Item
          key={m.value}
          icon={m.icon}
          title={m.title}
          subtitle={`Set default action to ${m.title}`}
          actions={
            <ActionPanel>
              <Action
                title={`Set to ${m.title}`}
                icon={m.icon}
                onAction={async () => {
                  await LocalStorage.setItem(PLAY_MODE_KEY, m.value);
                  await closeMainWindow();
                  await showToast({ style: Toast.Style.Success, title: `Default action: ${m.title}` });
                }}
              />
            </ActionPanel>
          }
        />
      ))}
      {installed === "not-installed" && (
        <List.Item
          key="enable"
          icon={Icon.PlusCircle}
          title="Enable Play Next & Play Later"
          subtitle="Install the macOS Shortcut to unlock these modes"
          actions={
            <ActionPanel>
              <Action
                title="Enable Play Next & Play Later"
                icon={Icon.PlusCircle}
                onAction={() => showInstallAlert()}
              />
            </ActionPanel>
          }
        />
      )}
    </List>
  );
}
