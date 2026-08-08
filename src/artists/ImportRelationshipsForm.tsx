import { Action, ActionPanel, Form, Icon, Toast, confirmAlert, Alert, showToast, useNavigation } from "@raycast/api";
import { usePromise } from "@raycast/utils";
import { useState } from "react";
import { importRelationshipsFromFile, getRelationshipBackupsDirPath } from "../lib/db";

// Form for importing a relationships JSON snapshot — produced by either
// `exportRelationships` (manual checkpoint) or the once-per-day automatic
// backup written by `writeDailyRelationshipsBackup`. Two submit modes:
//
//   • Merge — existing rows preserved; imported rows win on PK collision
//     for tables where overwriting makes sense (aliases, alias_groups,
//     manual_album_links, manual_album_attributions), and lose for tables
//     where the local row is the source of truth (memberships,
//     phantom_artists, suppressions, roster dismissals/exclusions).
//   • Replace All — DELETE FROM every relationship table first, then
//     import. Atomic restoration of a past snapshot.
//
// Replace mode prompts a confirmAlert before running because it's
// destructive; merge is safe.
export function ImportRelationshipsForm({ onComplete }: { onComplete?: () => void }) {
  const { pop } = useNavigation();
  const [isSaving, setIsSaving] = useState(false);
  const { data: defaultDir } = usePromise(getRelationshipBackupsDirPath);

  async function handleSubmit(values: { files: string[] }, mode: "merge" | "replace") {
    const path = values.files?.[0];
    if (!path) {
      await showToast({ style: Toast.Style.Failure, title: "Pick a JSON file" });
      return;
    }
    if (mode === "replace") {
      const ok = await confirmAlert({
        title: "Replace all relationships?",
        message:
          "Every alias, membership, phantom artist, manual album link, and roster suggestion in your current library will be deleted before the imported data is restored. This can't be undone.",
        primaryAction: { title: "Replace All", style: Alert.ActionStyle.Destructive },
      });
      if (!ok) return;
    }
    setIsSaving(true);
    try {
      const summary = await importRelationshipsFromFile(path, mode);
      // summary is "ok: phantoms +N, groups +N, ..." — strip the "ok: "
      // prefix for the toast.
      const message = summary.replace(/^ok:\s*/, "");
      await showToast({
        style: Toast.Style.Success,
        title: mode === "replace" ? "Relationships replaced" : "Relationships merged",
        message,
      });
      pop();
      setTimeout(() => onComplete?.(), 0);
    } catch (e) {
      await showToast({ style: Toast.Style.Failure, title: "Import Failed", message: String(e) });
    } finally {
      setIsSaving(false);
    }
  }

  return (
    <Form
      isLoading={isSaving}
      navigationTitle="Import All Relationships"
      actions={
        <ActionPanel>
          <Action.SubmitForm
            title="Import (Merge)"
            icon={Icon.PlusCircle}
            onSubmit={(values) => handleSubmit(values as { files: string[] }, "merge")}
          />
          <Action.SubmitForm
            title="Import (Replace All)"
            icon={Icon.ExclamationMark}
            onSubmit={(values) => handleSubmit(values as { files: string[] }, "replace")}
          />
        </ActionPanel>
      }
    >
      <Form.Description
        text={`Pick a relationships JSON snapshot — either a daily backup at ${defaultDir ?? "<library.db>/relationship-backups/"} or an export you saved manually.`}
      />
      <Form.FilePicker
        id="files"
        title="Backup File"
        allowMultipleSelection={false}
        canChooseFiles={true}
        canChooseDirectories={false}
      />
      <Form.Description
        text={
          "Merge — existing rows preserved; imported rows win on PK collision for aliases / manual links. Memberships and phantoms are kept where they already exist locally.\n\nReplace All — every relationship table is wiped before import. Use when restoring a known-good snapshot after corruption."
        }
      />
    </Form>
  );
}
