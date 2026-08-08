import { Action, ActionPanel, Detail, Icon, Toast, showToast, useNavigation } from "@raycast/api";
import { mergePhantomIntoRealInDb, suppressPhantomMergeInDb } from "../lib/db";

// Detail-view prompt for the lazy phantom→real same-name detection. Fired
// by usePhantomRealDetection when a phantom's name matches a real
// artistId and no suppression row exists for the pair.
//
// Resolution paths:
//   Merge Artists → mergePhantomIntoRealInDb (rewrites edges, deletes
//                   phantom, drops pending suppressions for this phantom)
//   Keep Separate → suppressPhantomMergeInDb (records the decision so we
//                   never re-prompt for this pair)
//   Esc           → silent dismiss; pair will be re-surfaced on next
//                   eligible view mount
export function PhantomRealMergePrompt({
  phantomId,
  phantomName,
  realArtistId,
  affiliations,
}: {
  phantomId: string;
  phantomName: string;
  realArtistId: string;
  affiliations: string[];
}) {
  const { pop } = useNavigation();

  const affiliationsList =
    affiliations.length > 0 ? affiliations.map((a) => `* ${a}`).join("\n") : "* _(no current affiliations)_";

  const markdown = `# Duplicate Artist Found

You just added solo music for **${phantomName}**.

Your library already contains a profile for this exact name, currently linked as a member of:

${affiliationsList}

> **Are they the same person?**
> Merging will combine these group affiliations with the newly added solo tracks. If you keep them separate, you can always link them later using the **Add Alias…** action.`;

  async function onMerge() {
    try {
      await mergePhantomIntoRealInDb(phantomId, realArtistId);
      await showToast({
        style: Toast.Style.Success,
        title: "Profiles Merged",
        message: `Successfully consolidated the profiles for ${phantomName}.`,
      });
      pop();
    } catch (e) {
      await showToast({ style: Toast.Style.Failure, title: "Couldn't Merge Profiles", message: String(e) });
    }
  }

  async function onKeepSeparate() {
    try {
      await suppressPhantomMergeInDb(phantomId, realArtistId);
      pop();
    } catch (e) {
      await showToast({ style: Toast.Style.Failure, title: "Couldn't Save Choice", message: String(e) });
    }
  }

  return (
    <Detail
      navigationTitle="Duplicate Artist Found"
      markdown={markdown}
      actions={
        <ActionPanel>
          <Action
            title="Merge Artists"
            icon={Icon.Link}
            shortcut={{ modifiers: ["cmd"], key: "return" }}
            onAction={onMerge}
          />
          <Action title="Keep Separate" icon={Icon.XMarkCircle} onAction={onKeepSeparate} />
        </ActionPanel>
      }
    />
  );
}
