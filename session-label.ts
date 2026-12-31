import type { Message, SessionInfo } from "./types.ts";

const MAX_TAB_LABEL_LENGTH = 60;

function cleanLabel(label: unknown): string | undefined {
  if (typeof label !== "string") return undefined;
  const cleaned = label.replace(/[\s\x00-\x1f\x7f-\x9f]+/g, " ").trim().slice(0, MAX_TAB_LABEL_LENGTH).trim();
  return cleaned || undefined;
}

/** The host tab a person knows an unnamed session by. Hosts number untitled tabs, so those use the workspace. */
export function sessionTab(session: SessionInfo): string | undefined {
  const location = session.hostLocation ?? session.herdrLocation;
  if (!session.runtimeFallbackAlias || location?.status !== "current") return undefined;
  const tab = cleanLabel(location.tab.label);
  return tab && !/^\d+$/.test(tab) ? tab : cleanLabel(location.workspace.label) ?? tab;
}

/** The shortest ID prefix of at least 8 characters, ending at a group, that no other listed session shares. */
export function sessionIdPrefixes(sessions: Array<{ id: string }>): Map<string, string> {
  const prefixes = new Map<string, string>();
  for (const session of sessions) {
    let longestSharedPrefix = 0;
    for (const other of sessions) {
      if (other.id === session.id) {
        continue;
      }
      let length = 0;
      while (length < session.id.length && session.id[length] === other.id[length]) {
        length += 1;
      }
      longestSharedPrefix = Math.max(longestSharedPrefix, length);
    }
    const minimumLength = Math.max(8, longestSharedPrefix + 1);
    const groupBoundary = session.id.indexOf("-", minimumLength);
    const length = groupBoundary === -1 ? minimumLength : groupBoundary;
    prefixes.set(session.id, session.id.slice(0, length));
  }
  return prefixes;
}

/** "tab (id)" for an unnamed session. Tab labels repeat, so the ID always follows. */
export function sessionTabLabel(session: SessionInfo, idPrefix = session.id.slice(0, 8)): string | undefined {
  const tab = sessionTab(session);
  return tab ? `${tab} (${idPrefix})` : undefined;
}

/** The tab an unnamed sender reported with its message. A session's own name always wins. */
export function senderTab(from: SessionInfo, message: Message): string | undefined {
  return from.runtimeFallbackAlias ? cleanLabel(message.senderTab) : undefined;
}

export function senderTabLabel(from: SessionInfo, message: Message): string | undefined {
  const tab = senderTab(from, message);
  if (!tab) return undefined;
  const reported = message.senderIdPrefix;
  const idPrefix = typeof reported === "string" && reported.length >= 8 && from.id.startsWith(reported) ? reported : from.id.slice(0, 8);
  return `${tab} (${idPrefix})`;
}

/** The ID in a displayed "label (id)", so a copied label works as a target. */
export function idFromLabel(target: string): string | undefined {
  return /^.+ \(([^()\s@]{8,})\)$/.exec(target.trim())?.[1];
}

/**
 * What each session is called in `name@machine`, by session ID: its tab, or its name if it has no tab,
 * when that alone identifies it, else "label (id)" when it is shared or has spaces. A label with "@"
 * cannot be part of a target, so that session goes by its full ID.
 */
export function remoteLabels(sessions: Array<{ id: string; name?: string; tab?: string }>): Map<string, string> {
  const uses = new Map<string, number>();
  for (const label of sessions.flatMap((session) => [session.name, session.tab])) {
    if (label) uses.set(label.toLowerCase(), (uses.get(label.toLowerCase()) ?? 0) + 1);
  }
  const prefixes = sessionIdPrefixes(sessions);
  return new Map(sessions.map(({ id, name, tab }): [string, string] => {
    const label = tab ?? name;
    if (!label || label.includes("@")) return [id, id];
    if (!/\s/.test(label) && uses.get(label.toLowerCase()) === 1) return [id, label];
    const withId = `${label} (${prefixes.get(id)!})`;
    return [id, idFromLabel(withId) ? withId : id];
  }));
}

/** What this session is called on other machines. */
export function ownRemoteLabel(sessions: SessionInfo[], sessionId: string | null | undefined): string | undefined {
  // CLI bridges are not sessions, and are missing from the roster other machines read.
  const peers = sessions.filter((session) => session.model !== "pi-intercom-cli");
  return sessionId ? remoteLabels(peers.map((session) => ({ id: session.id, name: session.name, tab: sessionTab(session) }))).get(sessionId) : undefined;
}
