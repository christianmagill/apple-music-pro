export interface QueueTrack {
  title: string;
  artist: string;
  album: string;
  genre: string;
  ceQI: number; // Queue item ID (for remove/move)
  albumId: string; // asai — for artwork lookup
  duration: number; // astm in milliseconds
}

export interface NowPlaying {
  title: string;
  artist: string;
  album: string;
  albumId: string;
}

export interface QueueState {
  nowPlaying: NowPlaying | null;
  history: QueueTrack[];
  playingNext: QueueTrack[];
  continuePlaying: QueueTrack[];
  /** Music.app's Autoplay lookahead — the tracks it will keep playing once the
   * real queue runs dry. Present only while the Autoplay toggle is on, and
   * always a rolling 10 tracks: Music.app never exposes more than that no
   * matter how large a span we request. */
  autoplay: QueueTrack[];
  playingNextCount: number;
  /** Where each forward section's first track sits in the flat index space that
   * DACP's move-pair addresses, taken from the section table's `ceQi` rather
   * than assumed from section order. Reordering is intra-section, so these stay
   * valid across an optimistic move. */
  sectionOffsets: { playingNext: number; continuePlaying: number; autoplay: number };
}

export interface DacpSession {
  sessionId: number;
  host: string;
  port: number;
  hsgid: string;
}

// Raw DAAP TLV entry from the parser
export interface DaapEntry {
  tag: string;
  children: DaapEntry[] | null;
  value: number | string | { hex: string } | null;
}
