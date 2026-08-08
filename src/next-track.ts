import { showHUD } from "@raycast/api";
import { tellMusic } from "./lib/applescript";

export default async function nextTrack() {
  await tellMusic("next track");
  await showHUD("Next Track");
}
