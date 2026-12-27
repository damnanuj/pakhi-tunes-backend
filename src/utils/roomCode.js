import { randomInt } from 'crypto';

/** A 4-digit room code. The unique index on `roomCode` catches one that is taken. */
export function randomRoomCode() {
  return String(randomInt(10_000)).padStart(4, '0');
}
