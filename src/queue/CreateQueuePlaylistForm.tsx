import { Action, ActionPanel, Form, Icon, showToast, Toast, useNavigation } from "@raycast/api";
import { useState } from "react";
import type { QueueState } from "./dacp/types";
import { lookupPersistentId } from "../lib/db";
import { prepareQueuePlaylist } from "../lib/applescript";
import { confirmOverwriteIfExists, defaultPlaylistName, validatePlaylistName } from "../lib/playlist-naming";

function CreatePlaylistFromQueueForm({ queue }: { queue: QueueState }) {
  const { pop } = useNavigation();
  const [nameError, setNameError] = useState<string | undefined>(undefined);
  const [isSaving, setIsSaving] = useState(false);

  const hasHistory = queue.history.length > 0;
  const hasNowPlaying = queue.nowPlaying !== null;
  const hasPlayingNext = queue.playingNext.length > 0;
  const hasContinuePlaying = queue.continuePlaying.length > 0;

  async function handleSubmit(values: {
    name: string;
    history?: boolean;
    nowPlaying?: boolean;
    playingNext?: boolean;
    continuePlaying?: boolean;
  }) {
    const nameErr = validatePlaylistName(values.name);
    if (nameErr) {
      setNameError(nameErr);
      return;
    }
    const name = values.name.trim();

    const tracks: { title: string; artist: string; album: string }[] = [];
    if (values.history) {
      for (const t of queue.history) tracks.push({ title: t.title, artist: t.artist, album: t.album });
    }
    if (values.nowPlaying && queue.nowPlaying) {
      tracks.push({
        title: queue.nowPlaying.title,
        artist: queue.nowPlaying.artist,
        album: queue.nowPlaying.album,
      });
    }
    if (values.playingNext) {
      for (const t of queue.playingNext) tracks.push({ title: t.title, artist: t.artist, album: t.album });
    }
    if (values.continuePlaying) {
      for (const t of queue.continuePlaying) tracks.push({ title: t.title, artist: t.artist, album: t.album });
    }

    if (tracks.length === 0) {
      await showToast({ style: Toast.Style.Failure, title: "Nothing Selected to Save" });
      return;
    }

    if (!(await confirmOverwriteIfExists(name))) return;

    setIsSaving(true);
    await showToast({ style: Toast.Style.Animated, title: "Saving queue to playlist…" });
    try {
      const ids = await Promise.all(tracks.map((t) => lookupPersistentId(t.title, t.artist, t.album)));
      const persistentIds: string[] = [];
      let skipped = 0;
      for (const id of ids) {
        if (id) persistentIds.push(id);
        else skipped++;
      }

      if (persistentIds.length === 0) {
        await showToast({
          style: Toast.Style.Failure,
          title: "No Matching Songs",
          message: "None of the queue tracks could be matched to songs in your library.",
        });
        return;
      }

      await prepareQueuePlaylist(persistentIds, name);
      const message = skipped > 0 ? `${persistentIds.length} tracks saved — ${skipped} skipped (not found)` : undefined;
      await showToast({
        style: Toast.Style.Success,
        title: `Saved "${name}"`,
        message,
      });
      pop();
    } catch (err) {
      await showToast({ style: Toast.Style.Failure, title: "Couldn't Save Playlist", message: String(err) });
    } finally {
      setIsSaving(false);
    }
  }

  return (
    <Form
      isLoading={isSaving}
      actions={
        <ActionPanel>
          <Action.SubmitForm title="Save Playlist" icon={Icon.PlusCircle} onSubmit={handleSubmit} />
        </ActionPanel>
      }
    >
      <Form.Description text="Save the current queue to a playlist so you can pick it up on another device. Stream-only tracks (radio/autoplay) that aren't in your library or playlists will be skipped." />
      <Form.TextField
        id="name"
        title="Playlist Name"
        defaultValue={defaultPlaylistName("Queue")}
        error={nameError}
        onChange={() => {
          if (nameError) setNameError(undefined);
        }}
      />
      <Form.Separator />
      {hasHistory && (
        <Form.Checkbox
          id="history"
          label={`History (${queue.history.length})`}
          defaultValue={false}
          storeValue={false}
        />
      )}
      {hasNowPlaying && <Form.Checkbox id="nowPlaying" label="Now Playing" defaultValue={true} storeValue={false} />}
      {hasPlayingNext && (
        <Form.Checkbox
          id="playingNext"
          label={`Playing Next (${queue.playingNext.length})`}
          defaultValue={true}
          storeValue={false}
        />
      )}
      {hasContinuePlaying && (
        <Form.Checkbox
          id="continuePlaying"
          label={`Continue Playing (${queue.continuePlaying.length})`}
          defaultValue={false}
          storeValue={false}
        />
      )}
    </Form>
  );
}

export function SavePlaylistAction({ queue }: { queue: QueueState | null }) {
  if (
    !queue ||
    (!queue.nowPlaying &&
      queue.history.length === 0 &&
      queue.playingNext.length === 0 &&
      queue.continuePlaying.length === 0)
  ) {
    return null;
  }
  return (
    <Action.Push
      title="Export Queue to Playlist"
      icon={Icon.SaveDocument}
      shortcut={{ modifiers: ["cmd", "shift"], key: "e" }}
      target={<CreatePlaylistFromQueueForm queue={queue} />}
    />
  );
}
