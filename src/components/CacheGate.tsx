import { List } from "@raycast/api";
import { ReactNode } from "react";
import { cacheExists } from "../lib/db";
import { ShortcutUpdateGate } from "./ShortcutUpdateGate";

/** Standard command shell for the library-backed view commands: shows the
 * "Ready to Sync" empty state until the cache exists (built by Search Music),
 * then renders `children` behind the shortcut-update gate. */
export function CacheGate({ children }: { children: ReactNode }) {
  if (!cacheExists()) {
    return (
      <List>
        <List.EmptyView
          title="Ready to Sync"
          description='Run the "Search Music" command to build your local database.'
        />
      </List>
    );
  }
  return <ShortcutUpdateGate>{children}</ShortcutUpdateGate>;
}
