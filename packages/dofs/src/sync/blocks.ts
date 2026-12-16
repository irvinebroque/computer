// Block planning: turn a cursor window into one transferable unit.
//
// A block is an ordered prefix of the coalesced change stream, bounded
// by the internal sizing profile. Determinism is the property the
// whole restart story rests on: the same `after` and `through` with the
// same profile must select the same entries, because an unacknowledged
// block is re-requested and the receiver has to absorb the replay as a
// no-op rather than as new work.
//
// Block sizing is never caller-visible. The public `pull()` and
// `push()` iterables take no budgets; these bounds exist so one block
// fits inside a Durable Object's CPU allowance.

import type { Database } from "../storage";
import type { ChangeEntry } from "./changes";
import { scanChanges } from "./coalesce";
import type { BlockProfile, SyncMode } from "./operations";
import type { ChangeCursor } from "./watermarks";

// Above either threshold an operation switches from shipping
// individual entries to shipping a compressed content-addressed pack.
// The measured package-install benchmark crossed both by a wide
// margin: 44,264 entries and an estimated 914 MB window.
export const PACK_THRESHOLD_ENTRIES = 20_000;
export const PACK_THRESHOLD_BYTES = 100 * 1024 * 1024;

export interface BlockObject {
  readonly hash: Uint8Array;
  readonly size: number;
}

export interface PlannedBlock {
  // Entries in wire order. Already coalesced, so one path appears at
  // most once.
  readonly entries: ChangeEntry[];
  // Unique objects referenced by this block's entries. Deduplicated
  // within the block only; duplicates across blocks are absorbed by
  // the receiver's content-addressed store, which is cheaper than
  // carrying operation-wide sent-object state.
  readonly objects: BlockObject[];
  readonly objectBytes: number;
  // Cursor to persist once this block is applied and acknowledged.
  // The target when the window drained, otherwise the last fully
  // selected entry — never a partially selected one.
  readonly cursor: ChangeCursor;
  // True when this block reached the fixed target, meaning the
  // operation is complete once this block commits.
  readonly drained: boolean;
}

export interface PlanBlockRequest {
  readonly after: ChangeCursor;
  readonly through: ChangeCursor;
  readonly profile: BlockProfile;
  readonly ignore?: string[];
  // A pull mode probe can stop without selecting any entries as soon
  // as the live path count proves the window needs a pack. Its cursor
  // must never be used to acknowledge delivery.
  readonly probeOnly?: boolean;
}

function toHex(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

// Objects referenced by one entry. Only file entries carry bytes;
// directories, symlinks, and tombstones are metadata only, which is
// why a delete-heavy window stays cheap regardless of entry count.
function objectsOf(entry: ChangeEntry): BlockObject[] {
  return entry.kind === "file" ? entry.chunks.map((c) => ({ hash: c.hash, size: c.size })) : [];
}

// Select an ordered prefix of the window.
//
// The entry limit and the unique-object byte limit both stop
// selection, with one exception: an entry selected into an empty block
// is always kept even if it alone exceeds the byte budget. Without
// that rule a file larger than the budget would be selected, rejected
// for being oversized, and retried at the same cursor forever.
export async function planBlock(db: Database, request: PlanBlockRequest): Promise<PlannedBlock> {
  return planBlockSync(db, request);
}

// The sender must pin or encode the selected objects before yielding.
// A concurrent overwrite can otherwise reap a chunk named by the block.
export function planBlockSync(db: Database, request: PlanBlockRequest): PlannedBlock {
  return planWindow(db, request).firstBlock;
}

export interface SelectModeRequest extends PlanBlockRequest {
  // Overridable so tests can cross a threshold without materialising
  // 20,000 files. Production callers use the module constants.
  readonly thresholdEntries?: number;
  readonly thresholdBytes?: number;
}

export interface ModeDecision {
  readonly mode: SyncMode;
  readonly firstBlock: PlannedBlock;
}

// The mode is fixed for the life of the operation. Only the first
// block is kept. If it fills before we know the mode, keep counting
// unique bytes and entries without buffering the rest of the window.
export async function selectMode(db: Database, request: SelectModeRequest): Promise<ModeDecision> {
  return planWindow(db, request, {
    maxEntries: request.thresholdEntries ?? PACK_THRESHOLD_ENTRIES,
    maxBytes: request.thresholdBytes ?? PACK_THRESHOLD_BYTES,
  });
}

function planWindow(
  db: Database,
  request: PlanBlockRequest,
  thresholds?: BlockProfile,
): ModeDecision {
  const { after, through, profile } = request;
  const entries: ChangeEntry[] = [];
  const objects: BlockObject[] = [];
  const seen = new Set<string>();
  let objectBytes = 0;
  let drained = true;
  let windowEntries = 0;
  let windowBytes = 0;
  const options = request.ignore === undefined ? { through } : { through, ignore: request.ignore };
  const window = scanChanges(db, after, options);
  if (request.probeOnly && window.livePaths >= profile.maxEntries) {
    return {
      mode: "pack",
      firstBlock: { entries, objects, objectBytes, cursor: after, drained: false },
    };
  }
  const reachedThreshold = () =>
    thresholds !== undefined &&
    (window.livePaths >= thresholds.maxEntries ||
      windowEntries >= thresholds.maxEntries ||
      windowBytes >= thresholds.maxBytes);

  for (const entry of window.entries) {
    // One more entry proves the block did not drain the window.
    if (entries.length >= profile.maxEntries) drained = false;
    if (!drained && (thresholds === undefined || reachedThreshold())) break;

    windowEntries++;
    const added: BlockObject[] = [];
    for (const object of objectsOf(entry)) {
      const key = toHex(object.hash);
      if (seen.has(key)) continue;
      seen.add(key);
      windowBytes += object.size;
      if (drained) added.push(object);
    }

    // The first entry always fits. Later entries must fit in full.
    if (entries.length > 0 && windowBytes > profile.maxBytes) drained = false;
    if (drained) {
      entries.push(entry);
      for (const object of added) objects.push(object);
      objectBytes = windowBytes;
    } else if (thresholds === undefined || reachedThreshold()) {
      break;
    }
  }

  const last = entries[entries.length - 1];
  const cursor = drained
    ? through
    : last === undefined
      ? after
      : { rev: last.rev, path: last.path };
  return {
    mode: reachedThreshold() ? "pack" : "entries",
    firstBlock: { entries, objects, objectBytes, cursor, drained },
  };
}
