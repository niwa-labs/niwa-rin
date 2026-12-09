/**
 * Whether the owner is working now: the native sessions he attached to an agent, as their watch last saw them.
 *
 * Attaching a session is the owner's own act, so an attached session that is neither paused nor over is him at
 * work. A pause is only the transcript going quiet; progress written after it says he is back.
 */

/** A session the owner is working in now. */
export interface Working {
  readonly session: string;
  readonly cwd: string;
  readonly agent: string;
}

/** The record types Rin tracks for owner presence. */
export const PRESENCE_TYPES = [
  "agent.attached",
  "agent.detached",
  "history.session.paused",
  "history.session.ended",
  "history.session.seen",
  "session.progress",
] as const;

/** `<harness> <native>`, the way an attachment names a session. */
export function sessionNameOf(session: unknown): string | undefined {
  const id = session as { harness?: unknown; native?: unknown } | undefined;
  return typeof id?.harness === "string" && typeof id.native === "string" ? `${id.harness} ${id.native}` : undefined;
}
