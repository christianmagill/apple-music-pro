import { showHUD } from "@raycast/api";
import { tellMusic } from "./lib/applescript";

export default async function previousTrack() {
  await tellMusic("previous track");
  await showHUD("Previous Track");
}
