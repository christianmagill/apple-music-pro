import { showHUD } from "@raycast/api";
import { tellMusic } from "./lib/applescript";

export default async function togglePlayPause() {
  await tellMusic("playpause");
  await showHUD("Toggled Play/Pause");
}
