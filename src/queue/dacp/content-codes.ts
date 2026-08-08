/**
 * DAAP content-codes tag type registry.
 *
 * Types fetched from Music.app's /content-codes endpoint (202 tags).
 * Queue-specific tags (ceQ*) aren't in that registry, so their types are
 * declared manually below.
 *
 * Type IDs: 1=uint8, 2=int8, 3=uint16, 5=uint32, 7=uint64, 9=string, 10=date, 11=version, 12=container
 */

// prettier-ignore
export const TAG_TYPES: Record<string, "uint8" | "int8" | "uint16" | "uint32" | "uint64" | "string" | "date" | "version" | "container"> = {
  // --- Containers (12) ---
  mcon: "container", mlcl: "container", mlit: "container", mbcl: "container",
  mdcl: "container", msrv: "container", mlog: "container", mupd: "container",
  mudl: "container", mccr: "container", avdb: "container", abro: "container",
  adbs: "container", aply: "container", apso: "container", arsv: "container",
  arif: "container", abal: "container", abar: "container", abcp: "container",
  abgn: "container", aeAD: "container",

  // --- Strings (9) ---
  minm: "string", msts: "string", mcna: "string", asal: "string", asar: "string",
  ascm: "string", ascp: "string", aseq: "string", asgn: "string", asdt: "string",
  asfm: "string", asul: "string", agrp: "string", asct: "string", ascn: "string",
  aslc: "string", aeSN: "string", aeEN: "string", asaa: "string", assn: "string",
  assa: "string", assl: "string", assu: "string", assc: "string", asss: "string",
  aeCR: "string", aeXD: "string", aeMX: "string", aecp: "string", awrk: "string",
  amvm: "string", aeDE: "string",

  // --- uint8 (1) ---
  mikd: "uint8", fch: "uint8", msau: "uint8", mslr: "uint8", msal: "uint8",
  msup: "uint8", mspi: "uint8", msex: "uint8", msbr: "uint8", msqy: "uint8",
  msix: "uint8", msrs: "uint8", muty: "uint8", aePP: "uint8", asco: "uint8",
  asur: "uint8", asdb: "uint8", aeSP: "uint8", asdk: "uint8", abpl: "uint8",
  apsm: "uint8", aprm: "uint8", aePC: "uint8", ascr: "uint8", aeHV: "uint8",
  aeMK: "uint8", asgp: "uint8", aePS: "uint8", ashp: "uint8", asbk: "uint8",
  aeSG: "uint8", aeHD: "uint8", mdst: "uint8", ases: "uint8", aeCM: "uint8",
  asrs: "uint8", aslr: "uint8", asas: "uint8", aeCK: "uint8", aeGs: "uint8",
  aels: "uint8", ajal: "uint8", ajcA: "uint8", ajuw: "uint8", ajAV: "uint8",
  ajAT: "uint8", ajAE: "uint8", ajAS: "uint8",

  // --- int8 (2) ---
  asrv: "int8",

  // --- uint16 (3) ---
  mcty: "uint16", ated: "uint16", asgr: "uint16", asbr: "uint16", asdc: "uint16",
  asdn: "uint16", astc: "uint16", astn: "uint16", asyr: "uint16", asbt: "uint16",
  ased: "uint16", mext: "uint16", meip: "uint16", asac: "uint16", amvc: "uint16",
  amvn: "uint16",

  // --- uint32 (5) ---
  miid: "uint32", mcti: "uint32", mpco: "uint32", mstt: "uint32", mimc: "uint32",
  mctc: "uint32", mrco: "uint32", mtco: "uint32", msas: "uint32", mstm: "uint32",
  msdc: "uint32", mlid: "uint32", musr: "uint32", mcnm: "uint32", assr: "uint32",
  assz: "uint32", asst: "uint32", assp: "uint32", astm: "uint32", aeNV: "uint32",
  aeAI: "uint32", aePI: "uint32", aeCI: "uint32", aeGI: "uint32", ascd: "uint32",
  ascs: "uint32", aeSF: "uint32", aeES: "uint32", aeSU: "uint32", aeGH: "uint32",
  aeGD: "uint32", aeGE: "uint32", asbo: "uint32", meds: "uint32", meia: "uint32",
  aeDV: "uint32", aeDP: "uint32", aeMk: "uint32", aspc: "uint32", agac: "uint32",
  aeCS: "uint32", aeRS: "uint32", aeRD: "uint32", aeRP: "uint32", aeRU: "uint32",
  asvc: "uint32", aeMC: "uint32", agma: "uint32", agmi: "uint32", askp: "uint32",
  aeSV: "uint32",

  // --- uint64 (7) ---
  mper: "uint64", aeSI: "uint64", aeGU: "uint64", aeGR: "uint64", asai: "uint64",
  asls: "uint64", aeSE: "uint64", aeDR: "uint64", aeND: "uint64", aeK1: "uint64",
  aeK2: "uint64", asri: "uint64", mrpr: "uint64", aeCd: "uint64", aeCU: "uint64",
  aeCF: "uint64", aeDL: "uint64", aeFA: "uint64",

  // --- date (10) ---
  mstc: "date", asda: "date", asdm: "date", asdr: "date", asdp: "date",
  aspl: "date", askd: "date", aelr: "date",

  // --- version (11) ---
  mpro: "version", apro: "version",

  // --- Apple queue extensions (not in the /content-codes registry) ---
  ceQS: "container", // Queue section metadata container
  ceQn: "string",    // Track title (local library tracks)
  ceQP: "string",    // Cloud-track display strings (Apple Music): first ceQP is the title, second is "artist — album". Without this, parseDaap stores ceQP as hex and extractTracksFromTree silently drops every cloud-only track.
  ceQr: "string",    // Track artist
  ceQa: "string",    // Track album
  ceQg: "string",    // Track genre
  ceQI: "uint32",    // Queue item ID (for remove)
  ceQi: "uint32",    // Section index
  ceQm: "uint32",    // Section track count
  ceQu: "uint8",     // Queue active flag
  ceQk: "uint32",    // Unknown queue metadata
  ceQs: "uint64",    // Unknown (binary blob, possibly track/DB IDs)
  ceGS: "uint8",     // Unknown

  // --- Play status tags ---
  cmst: "container", // Play status container
  cmsr: "uint32",    // Server revision
  caps: "uint8",     // Play status (4=playing, 3=paused, 2=stopped)
  cash: "uint8",     // Shuffle status
  carp: "uint8",     // Repeat status
  cafs: "uint8",     // Full screen
  cavs: "uint8",     // Visualizer
  cavc: "uint8",     // Volume controllable
  caas: "uint32",    // Available shuffle states
  caar: "uint32",    // Available repeat states
  cafe: "uint8",     // Full screen enabled
  cave: "uint8",     // Visualizer enabled
  cann: "string",    // Now playing track name
  cana: "string",    // Now playing artist
  canl: "string",    // Now playing album
  cang: "string",    // Now playing genre
  canp: "uint64",    // Now playing persistent ID (actually 16 bytes, needs investigation)
  cmmk: "uint32",    // Media kind
  casa: "uint32",    // Available sort states
  cant: "uint32",    // Track remaining time
  cast: "uint32",    // Track total time
  casu: "uint8",     // Unknown status flag
  casc: "uint8",     // Unknown status flag
  caks: "uint8",     // Unknown status flag
};
