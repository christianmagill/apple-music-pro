import { Action, ActionPanel, Icon, open, showToast, Toast } from "@raycast/api";
import { exportRelationshipsToFile, getRelationshipBackupsDirPath } from "../lib/db";
import { ImportRelationshipsForm } from "./ImportRelationshipsForm";

/** Shared action section for relationships export/import + the rolling
 * daily-backups folder. Embedded in every row's ActionPanel so the
 * safety-net actions are reachable from anywhere on the dashboard, not
 * just the empty state. */
export function BackupActions({ push }: { push: (view: React.ReactNode) => void }) {
  async function handleExport() {
    try {
      // YYYYMMDD-HHMMSS: strip the date dashes and time colons from the
      // ISO string, drop the fractional seconds, swap the T separator
      // for a dash.
      const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..+/, "").replace("T", "-");
      const home = process.env.HOME;
      if (!home) throw new Error("HOME env var is empty");
      const downloads = `${home}/Downloads`;
      const filename = `apple-music-pro-relationships-${stamp}.json`;
      const path = `${downloads}/${filename}`;
      await exportRelationshipsToFile(path);
      // Verify the Swift bridge actually wrote the file. If the binary
      // is stale (e.g. swift build wasn't run after adding the bridge),
      // Raycast may swallow the function call and we'd get a misleading
      // success toast with no file on disk. Surface a real error if so.
      const fs = await import("fs");
      if (!fs.existsSync(path)) {
        throw new Error(
          `Swift bridge returned ok but file is missing at ${path}. Try a Swift rebuild (cd swift && swift build) + extension rebuild.`,
        );
      }
      const { execFile } = await import("child_process");
      execFile("open", ["-R", path]);
      await showToast({
        style: Toast.Style.Success,
        title: "Exported Relationships",
        message: `Saved to ~/Downloads/${filename}`,
      });
    } catch (e) {
      await showToast({ style: Toast.Style.Failure, title: "Export Failed", message: String(e) });
    }
  }

  return (
    <ActionPanel.Section title="Backups">
      <Action
        title="Export All Relationships"
        icon={Icon.Download}
        shortcut={{ modifiers: ["cmd", "shift"], key: "x" }}
        onAction={handleExport}
      />
      <Action
        title="Import All Relationships…"
        icon={Icon.Upload}
        shortcut={{ modifiers: ["cmd", "shift"], key: "i" }}
        onAction={() => push(<ImportRelationshipsForm />)}
      />
      <Action
        title="Reveal Backups Folder in Finder"
        icon={Icon.Folder}
        onAction={async () => {
          try {
            const dir = await getRelationshipBackupsDirPath();
            const fs = await import("fs");
            try {
              fs.mkdirSync(dir, { recursive: true });
            } catch {
              // ignore
            }
            await open(dir);
          } catch (e) {
            await showToast({ style: Toast.Style.Failure, title: "Couldn't Open Folder", message: String(e) });
          }
        }}
      />
    </ActionPanel.Section>
  );
}
