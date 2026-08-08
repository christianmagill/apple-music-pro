import { Action, ActionPanel, Form, Icon, Toast, showToast, useNavigation } from "@raycast/api";
import { useState } from "react";
import { createSplitProfileInDb, moveAlbumToProfileInDb } from "../lib/db";

// Form that creates a fresh phantom intended to receive manually-attributed
// albums (Split Artist feature). When `moveAlbumId` is provided, the form
// also moves that album to the new profile in a follow-up call — used by
// the workspace's "Create New Profile..." submenu entry on an album row.
//
// Auto-disambiguation: if the submitted name collides with an existing
// section name in `existingNames`, we append " (2)" / " (3)" / ... before
// writing. Encourages the user to differentiate the name themselves (via
// the description text + placeholder hint) but never blocks submit.
export function CreateSplitProfileForm({
  sourceArtistName,
  existingNames,
  moveAlbumId,
  onComplete,
}: {
  sourceArtistName: string;
  existingNames: string[];
  moveAlbumId?: string;
  onComplete: (phantomId: string) => void;
}) {
  const { pop } = useNavigation();
  const [nameError, setNameError] = useState<string | undefined>(undefined);
  const [isSaving, setIsSaving] = useState(false);

  function disambiguate(name: string): string {
    const taken = new Set([sourceArtistName, ...existingNames].map((s) => s.toLowerCase()));
    if (!taken.has(name.toLowerCase())) return name;
    for (let n = 2; n < 100; n++) {
      const candidate = `${name} (${n})`;
      if (!taken.has(candidate.toLowerCase())) return candidate;
    }
    return name;
  }

  async function handleSubmit(values: { name: string }) {
    const raw = values.name.trim();
    if (!raw) {
      setNameError("Display name is required");
      return;
    }
    const finalName = disambiguate(raw);
    setIsSaving(true);
    try {
      const phantomId = await createSplitProfileInDb(finalName);
      if (moveAlbumId) {
        await moveAlbumToProfileInDb(moveAlbumId, phantomId);
      }
      await showToast({
        style: Toast.Style.Success,
        title: moveAlbumId ? "Moved to New Profile" : "Profile Created",
        message: finalName !== raw ? `Saved as "${finalName}"` : finalName,
      });
      // Pop first, defer the parent's revalidate to the next tick — mirrors
      // CreatePhantomArtistForm's pattern. Avoids the root-command UI wedge
      // when pop + revalidate happen in the same microtask.
      pop();
      setTimeout(() => onComplete(phantomId), 0);
    } catch (e) {
      await showToast({ style: Toast.Style.Failure, title: "Couldn't Create Profile", message: String(e) });
    } finally {
      setIsSaving(false);
    }
  }

  return (
    <Form
      isLoading={isSaving}
      navigationTitle="Create Separate Profile"
      actions={
        <ActionPanel>
          <Action.SubmitForm title="Create Profile" icon={Icon.PlusCircle} onSubmit={handleSubmit} />
        </ActionPanel>
      }
    >
      <Form.Description
        text={`Create a new profile to assign albums to. Since these artists share the exact same name, we recommend adding a brief tag (e.g. "${sourceArtistName} (Jazz)") so you can easily tell them apart when managing album attribution.`}
      />
      <Form.TextField
        id="name"
        title="Display Name"
        defaultValue={sourceArtistName}
        placeholder={`${sourceArtistName} (Genre)`}
        error={nameError}
        onChange={() => {
          if (nameError) setNameError(undefined);
        }}
      />
    </Form>
  );
}
