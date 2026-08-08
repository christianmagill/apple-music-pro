import { Action, ActionPanel, Form, Icon, Toast, showToast, useNavigation } from "@raycast/api";
import { useState } from "react";
import { ArtistRow } from "../lib/types";
import { createPhantomAndLinkInDb } from "../lib/db";

// Form that creates a new phantom artist and links it as a member or
// affiliation of `currentArtist`. Direction picks which side of the new
// membership edge gets the phantom: in "roster" mode the phantom becomes
// a member of currentArtist; in "affiliations" mode currentArtist becomes
// a member of the phantom.
export function CreatePhantomArtistForm({
  initialName,
  currentArtist,
  direction,
  onComplete,
}: {
  initialName: string;
  currentArtist: ArtistRow;
  direction: "roster" | "affiliations";
  onComplete: () => void;
}) {
  const { pop } = useNavigation();
  const [nameError, setNameError] = useState<string | undefined>(undefined);
  const [isSaving, setIsSaving] = useState(false);

  const contextLabel =
    direction === "roster"
      ? `Adding to Roster: ${currentArtist.artist}`
      : `Adding Affiliation for: ${currentArtist.artist}`;
  const submitTitle = direction === "roster" ? "Create & Add to Roster" : "Create & Add Affiliation";

  async function handleSubmit(values: { name: string }) {
    const name = values.name.trim();
    if (!name) {
      setNameError("Name is required");
      return;
    }
    setIsSaving(true);
    try {
      await createPhantomAndLinkInDb(name, currentArtist.artistId, direction);
      await showToast({
        style: Toast.Style.Success,
        title: "Artist Created",
        message:
          direction === "roster"
            ? `"${name}" was created and added to ${currentArtist.artist}'s roster.`
            : `"${name}" was created as a new affiliation for ${currentArtist.artist}.`,
      });
      // Pop first, defer the parent's revalidate to the next tick. Calling
      // both in the same microtask wedges Raycast's root command UI in
      // certain navigation depths — see the matching defer in
      // ManageMembershipsView's `add` (which now just calls revalidate
      // directly since it owns the same view).
      pop();
      setTimeout(() => onComplete(), 0);
    } catch (e) {
      await showToast({ style: Toast.Style.Failure, title: "Couldn't Create Profile", message: String(e) });
    } finally {
      setIsSaving(false);
    }
  }

  return (
    <Form
      isLoading={isSaving}
      navigationTitle="Create New Artist"
      actions={
        <ActionPanel>
          <Action.SubmitForm title={submitTitle} icon={Icon.PlusCircle} onSubmit={handleSubmit} />
        </ActionPanel>
      }
    >
      <Form.Description text="Please verify the spelling. Exact names make it easier to group this profile with any solo music you add later." />
      <Form.TextField
        id="name"
        title="Artist Name"
        defaultValue={initialName}
        error={nameError}
        onChange={() => {
          if (nameError) setNameError(undefined);
        }}
      />
      <Form.Description text={contextLabel} />
    </Form>
  );
}
