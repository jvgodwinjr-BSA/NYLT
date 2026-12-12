// Grid and app constants. Change PACK_ID to run a different content pack.
export const PACK_ID = 'nylt-27-1';
// Cache key for runtime fetches (pack CSVs, roster.enc). Bump with `npm run cache-bust`.
export const ASSET_V = '20';
export const SLOT_MIN = 15;            // the time spine
export const PX_PER_SLOT = 16;         // vertical pixels per 15 minutes
export const DAY_START_MIN = 6 * 60;   // canvas top for a full day
export const DAY_END_MIN = 23 * 60 + 30;
export const GUTTER_PX = 48;
export const LANE_PX = 176;
export const LANE_MIN_PX = 104;        // narrower than this and a block name is unreadable
export const PHONE_MAX_PX = 760;       // the one breakpoint the phone layout keys off

export const isPhone = () => typeof window !== 'undefined' && window.innerWidth <= PHONE_MAX_PX;

/**
 * How wide a lane is. Fixed on a desktop; on a phone, narrow enough that a whole day fits the
 * screen, because a schedule you have to scroll sideways to read is a schedule nobody reads.
 *
 * A function rather than a constant because the answer depends on the viewport and on how many
 * lanes the event has. Everything that positions a block — the canvas and the drag maths — must
 * call this, or blocks land in the wrong lane.
 */
export function laneWidth(trackCount = 3) {
  if (!isPhone()) return LANE_PX;
  const fit = Math.floor((window.innerWidth - GUTTER_PX - 10) / Math.max(1, trackCount));
  return Math.max(LANE_MIN_PX, Math.min(LANE_PX, fit));
}
export const STORAGE_KEY = (packId) => `program-scheduler:v1:${packId}`;
export const TYPE_ORDER = ['presentation', 'meal', 'ceremony', 'meeting', 'outpost', 'game', 'logistics', 'staff_task', 'other'];
