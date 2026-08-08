import { Action, ActionPanel, Icon, showToast, Toast } from "@raycast/api";
import { ratingAccessory } from "../lib/format";
import { setExtendedSongFavorited, setRatingById, setSongFavorited } from "../lib/applescript";
import { updateSongRatingInDb, updateSongFavoritedInDb } from "../lib/db";

type StarKey = "1" | "2" | "3" | "4" | "5";

/** Shared "Rate Song" submenu used by song-row action panels.
 * Drives the Music.app rating (via AppleScript) and the cached DB row,
 * surfaces a confirmation toast, and notifies the parent so it can run
 * optimistic UI updates. */
export function RatingSubmenu({
  songId,
  rating,
  onRated,
}: {
  songId: string;
  rating: number;
  onRated: (newRating: number) => void;
}) {
  const apply = async (value: number, toastTitle: string) => {
    onRated(value);
    await setRatingById(songId, value);
    updateSongRatingInDb(songId, value).catch(() => {});
    await showToast({ style: Toast.Style.Success, title: toastTitle });
  };

  return (
    <ActionPanel.Submenu title="Rate Song" icon={Icon.Star} shortcut={{ modifiers: ["cmd", "shift"], key: "s" }}>
      <Action
        title="No Rating"
        icon={rating === 0 ? Icon.Checkmark : Icon.Circle}
        shortcut={{ modifiers: ["opt"], key: "0" }}
        onAction={() => apply(0, "Rating cleared")}
      />
      {[1, 2, 3, 4, 5].map((stars) => {
        const value = stars * 20;
        return (
          <Action
            key={stars}
            title={ratingAccessory(value)}
            icon={rating === value ? Icon.Checkmark : Icon.Circle}
            shortcut={{ modifiers: ["opt"], key: String(stars) as StarKey }}
            onAction={() => apply(value, `Rated ${stars} stars`)}
          />
        );
      })}
    </ActionPanel.Submenu>
  );
}

/** Shared "Favorite Song" / "Unfavorite Song" toggle. Drives the Music.app
 * favorite state and the cached DB row, surfaces a toast, and notifies
 * the parent for optimistic UI. Pass `isExtended` for extended tracks
 * (songs.inLibrary = 0) so the write goes through source-playlist scoping —
 * favoriting works on them (probed; see setExtendedSongFavorited), unlike
 * rating, which Music's scripting refuses on shared tracks. */
export function FavoriteAction({
  songId,
  isLoved,
  isExtended = false,
  onChanged,
}: {
  songId: string;
  isLoved: boolean;
  isExtended?: boolean;
  onChanged: (newValue: boolean) => void;
}) {
  return (
    <Action
      title={isLoved ? "Unfavorite Song" : "Favorite Song"}
      icon={isLoved ? Icon.HeartDisabled : Icon.Heart}
      shortcut={{ modifiers: ["cmd", "shift"], key: "f" }}
      onAction={async () => {
        const newState = !isLoved;
        onChanged(newState);
        await (isExtended ? setExtendedSongFavorited(songId, newState) : setSongFavorited(songId, newState));
        updateSongFavoritedInDb(songId, newState).catch(() => {});
        await showToast({
          style: Toast.Style.Success,
          title: newState ? "Song favorited" : "Song unfavorited",
        });
      }}
    />
  );
}
