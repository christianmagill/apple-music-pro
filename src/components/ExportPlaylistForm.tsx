import { Action, ActionPanel, confirmAlert, Form, Icon, showToast, Toast, useNavigation } from "@raycast/api";
import { usePromise } from "@raycast/utils";
import { useState } from "react";
import { confirmOverwriteIfExists, defaultPlaylistName, validatePlaylistName } from "../lib/playlist-naming";
import { fetchBrowseSongIds } from "../lib/swift-search";
import { dispatchJob } from "../lib/worker/spawn";

// Above this, a bulk add is slow enough (per-track library scan in Music.app) to
// warrant a heads-up before committing.
const LARGE_EXPORT = 500;

/** Names a new playlist and freezes the current search's song results into it.
 * `loadedSongIds` is passed when the whole result set is already on screen (a
 * scored search, or a browse that fit one chunk) — otherwise the ids are fetched
 * unbounded from Swift (`fetchBrowseSongIds`) so a large browse exports every
 * match, not just the visible window. Either way the order matches the display. */
export function ExportPlaylistForm({
  query,
  seed,
  loadedSongIds,
}: {
  query: string;
  seed: number;
  loadedSongIds: string[] | null;
}) {
  const { pop } = useNavigation();
  const [name, setName] = useState(() => defaultPlaylistName("Search"));
  const [nameError, setNameError] = useState<string | undefined>(undefined);

  const { data: songIds, isLoading } = usePromise(
    async (q: string, s: number, loaded: string[] | null) => loaded ?? (await fetchBrowseSongIds(q, s)),
    [query, seed, loadedSongIds],
  );
  const count = songIds?.length ?? 0;

  async function handleSubmit(values: { name: string }) {
    const nameErr = validatePlaylistName(values.name);
    if (nameErr) {
      setNameError(nameErr);
      return;
    }
    const n = values.name.trim();
    if (!songIds || songIds.length === 0) {
      await showToast({ style: Toast.Style.Failure, title: "No songs to export" });
      return;
    }

    if (songIds.length > LARGE_EXPORT) {
      const ok = await confirmAlert({
        title: `Export ${songIds.length.toLocaleString()} songs?`,
        message:
          "Adding this many tracks runs in the background and can take a few minutes. Library syncing pauses during the export; you'll get a notification when it finishes.",
        primaryAction: { title: "Export" },
        dismissAction: { title: "Cancel" },
      });
      if (!ok) return;
    }
    if (!(await confirmOverwriteIfExists(n))) return;

    // Hand the fill off to the detached worker so it survives us popping back to
    // the search. The job file holds the id list; completion surfaces via the
    // job-notice system wherever the user is (WORKER-PLAN-v2 §7). Cap runtime
    // generously by size (~60ms/track headroom over the ~18-36ms real cost) so a
    // full-library export isn't killed by the doer's 30-min default backstop.
    dispatchJob({
      type: "export",
      title: `Exporting to "${n}"`,
      params: { songIds, name: n },
      maxRuntimeMs: Math.max(30 * 60 * 1000, songIds.length * 60),
    });
    await showToast({
      style: Toast.Style.Success,
      title: `Exporting to "${n}"…`,
      message: `${songIds.length.toLocaleString()} song${songIds.length === 1 ? "" : "s"} — running in the background`,
    });
    pop();
  }

  return (
    <Form
      isLoading={isLoading}
      actions={
        <ActionPanel>
          <Action.SubmitForm title="Export to Playlist" icon={Icon.SaveDocument} onSubmit={handleSubmit} />
        </ActionPanel>
      }
    >
      <Form.TextField
        id="name"
        title="Playlist Name"
        placeholder="New playlist name"
        value={name}
        error={nameError}
        onChange={(v) => {
          setName(v);
          if (nameError) setNameError(undefined);
        }}
      />
      <Form.Description
        title="Songs"
        text={isLoading ? "Counting…" : `${count.toLocaleString()} song${count === 1 ? "" : "s"} will be exported`}
      />
    </Form>
  );
}
