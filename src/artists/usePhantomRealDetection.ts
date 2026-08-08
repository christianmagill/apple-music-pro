import { useNavigation } from "@raycast/api";
import { executeSQL } from "@raycast/utils";
import React, { useEffect, useRef } from "react";
import { escapeSQL, getLibraryDbPath, resolveArtistNameExpr } from "../lib/db";
import { PhantomRealMergePrompt } from "./PhantomRealMergePrompt";

const dbPath = getLibraryDbPath();

interface PendingPair {
  phantomId: string;
  phantomName: string;
  realArtistId: string;
}

// Lazy detection of phantom↔real same-name overlaps. Called from
// ArtistAlbumsView with the currently-viewed artist's id; only fires
// when that artist is one side of the pending pair, so the prompt is
// always contextually relevant to what the user is looking at. Runs
// once per mount via useRef gate.
export function usePhantomRealDetection(artistId: string) {
  const { push } = useNavigation();
  const firedRef = useRef(false);

  useEffect(() => {
    if (firedRef.current) return;
    firedRef.current = true;

    (async () => {
      const pairs = await executeSQL<PendingPair>(dbPath, buildPendingPairsQuery(artistId));
      if (pairs.length === 0) return;

      const first = pairs[0];
      const affiliations = await executeSQL<{ name: string }>(dbPath, buildPhantomAffiliationsQuery(first.phantomId));

      push(
        React.createElement(PhantomRealMergePrompt, {
          phantomId: first.phantomId,
          phantomName: first.phantomName,
          realArtistId: first.realArtistId,
          affiliations: affiliations.map((a) => a.name),
        }),
      );
    })();
  }, []);
}

function buildPendingPairsQuery(artistId: string): string {
  // Match phantoms to real artists on lowercased+trimmed names, scoped to
  // pairs where the currently-viewed artistId is either the phantom or
  // the real side. Exclude pairs with a prior "Keep Separate" suppression.
  // The phantom row gets deleted on a successful merge, so a merged pair
  // naturally drops out of future detection.
  const e = escapeSQL(artistId);
  return `
    SELECT pa.id AS phantomId, pa.name AS phantomName, a.artistId AS realArtistId
    FROM phantom_artists pa
    JOIN (SELECT DISTINCT artistId, artist FROM albums) a
      ON LOWER(TRIM(pa.name)) = LOWER(TRIM(a.artist))
    LEFT JOIN artist_merge_suppressions s
      ON s.phantom_id = pa.id AND s.real_artist_id = a.artistId
    WHERE s.phantom_id IS NULL
      AND (pa.id = '${e}' OR a.artistId = '${e}')
  `;
}

function buildPhantomAffiliationsQuery(phantomId: string): string {
  const e = escapeSQL(phantomId);
  // Same name-resolution chain as ManageMembershipsView uses — group_id can be
  // a phantom UUID, a raw artistId, or an aliased member id (resolved to its
  // group's display via artist_links.canonical_id).
  return `
    SELECT
      ${resolveArtistNameExpr("m.group_id")} AS name
    FROM artist_memberships m
    WHERE m.member_id = '${e}'
    ORDER BY name COLLATE NOCASE
  `;
}
