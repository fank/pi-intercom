import { idFromLabel, remoteLabels } from "./session-label.ts";

const SESSION_ID_IN_PATH = /_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;
export const DISCOVERY_TIMEOUT_MS = 5_000;

export interface SavedMachine {
  label: string;
  target: string;
  enabled: boolean;
}

export interface RemoteAgent {
  name: string;
  /** Host tab of a session without its own name. */
  tab?: string;
  sessionId?: string;
  cwd?: string;
  /** Herdr agent_status or the intercom roster status, e.g. "idle" or "working". */
  status?: string;
}

export interface RemoteSession extends RemoteAgent {
  /** `<tab-or-name>@<machine>`, with a short ID when the label alone would not reach exactly this session. */
  address: string;
}

export interface RemoteSessionList {
  machine: SavedMachine;
  sessions: RemoteSession[];
}

export interface DiscoveredRemoteAgent {
  machine: SavedMachine;
  agent: RemoteSession;
}

export interface DiscoveryDeps {
  run: (command: string, args: string[], stdin?: string, timeoutMs?: number) => Promise<{
    stdout: string;
    stderr: string;
    code: number;
    timedOut?: boolean;
  }>;
  herdrBin: string;
  /** Match the target only as a session ID, even one that is not a UUID. Replies must not reach a session by name. */
  exactSessionId?: boolean;
  discoveryTimeoutMs?: number;
}

// ssh prompts on the controlling terminal even when stdin is a pipe; batch mode makes a password or host-key prompt fail instead of taking over Pi's terminal.
export const DIRECT_SSH_OPTIONS = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=5"];
// The agent supplies this host, so it must not start with "-" (ssh would read it as an option).
const SSH_HOST = /^[A-Za-z0-9_.][A-Za-z0-9_.-]*$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseJsonOutput(raw: string, operation: string): unknown {
  try {
    const parsed = JSON.parse(raw);
    if (isRecord(parsed) && "result" in parsed) return parsed.result;
    return parsed;
  } catch {
    throw new Error(`${operation} returned invalid JSON.`);
  }
}

export function parseSavedMachines(raw: string): SavedMachine[] {
  const value = parseJsonOutput(raw, "herdr machine list");
  const rows = Array.isArray(value) ? value : isRecord(value) && Array.isArray(value.machines) ? value.machines : [];
  return rows.flatMap((row): SavedMachine[] => {
    if (!isRecord(row) || typeof row.label !== "string" || typeof row.target !== "string") return [];
    return [{ label: row.label, target: row.target, enabled: row.enabled !== false }];
  });
}

export function parseRemoteAgents(raw: string): RemoteAgent[] {
  const value = parseJsonOutput(raw, "herdr agent list");
  const rows = isRecord(value) && Array.isArray(value.agents) ? value.agents : [];
  return rows.flatMap((row): RemoteAgent[] => {
    if (!isRecord(row) || row.agent !== "pi") return [];
    const agentSession = isRecord(row.agent_session) ? row.agent_session : undefined;
    const sessionPath = agentSession?.kind === "path" && typeof agentSession.value === "string" ? agentSession.value : undefined;
    const sessionId = sessionPath?.match(SESSION_ID_IN_PATH)?.[1];
    // Herdr only reports a name for renamed panes; an unnamed Pi session is addressed by its session id.
    const name = typeof row.name === "string" && row.name ? row.name : sessionId;
    if (!name) return [];
    return [{
      name,
      ...(sessionId ? { sessionId } : {}),
      ...(typeof row.cwd === "string" ? { cwd: row.cwd } : {}),
      ...(typeof row.agent_status === "string" ? { status: row.agent_status } : {}),
    }];
  });
}

export function parseCrossMachineTarget(target: string): { agentTarget: string; machineLabel: string } {
  const parts = target.split("@");
  // "label (id)@machine", as list-remote shows it, is the one form with spaces.
  if (parts.length !== 2 || parts.some((part, index) => !part || (/\s/.test(part) && !(index === 0 && idFromLabel(part) && !/[\x00-\x1f\x7f]/.test(part))))) {
    throw new Error(`Invalid remote target "${target}"; expected name@machine or full-session-uuid@machine.`);
  }
  return { agentTarget: parts[0], machineLabel: parts[1] };
}

export async function listSavedMachines(deps: DiscoveryDeps): Promise<SavedMachine[]> {
  const listed = await deps.run(deps.herdrBin, ["machine", "list", "--json"], undefined, deps.discoveryTimeoutMs ?? DISCOVERY_TIMEOUT_MS);
  if (listed.code !== 0) throw new Error(`Could not list Herdr saved machines: ${listed.timedOut ? "timed out" : listed.stderr.trim() || `exit ${listed.code}`}`);
  return parseSavedMachines(listed.stdout);
}

export async function listMachineAgents(machine: SavedMachine, deps: DiscoveryDeps): Promise<RemoteAgent[]> {
  const result = await deps.run(deps.herdrBin, ["--machine", machine.label, "agent", "list"], undefined, deps.discoveryTimeoutMs ?? DISCOVERY_TIMEOUT_MS);
  if (result.code !== 0) {
    // Herdr prints Rust debug errors: Error: Custom { kind: …, error: "machine 'x': reason" }.
    const herdrError = result.stderr.match(/error: "((?:[^"\\]|\\.)*)"/)?.[1]?.replace(/\\(.)/g, "$1").replace(/^machine '[^']*': /, "");
    const detail = result.timedOut ? "timed out" : herdrError ?? (result.stderr.trim() || `exit ${result.code}`);
    const hint = /does not support machine API forwarding/.test(detail)
      ? ` Its running Herdr server is too old; update Herdr there, then run \`herdr --remote ${machine.target}\` in a terminal to replace the server.`
      : "";
    throw new Error(`Saved Herdr machine "${machine.label}" is unreachable: ${detail.replace(/\.$/, "")}.${hint}`);
  }
  try {
    return parseRemoteAgents(result.stdout);
  } catch (error) {
    const detail = error instanceof Error ? error.message : "invalid response";
    throw new Error(`Saved Herdr machine "${machine.label}" is unreachable: ${detail}`);
  }
}

async function listSshAgents(host: string, deps: DiscoveryDeps & { remoteCommand: string }): Promise<RemoteAgent[]> {
  const result = await deps.run("ssh", [...DIRECT_SSH_OPTIONS, host, `${deps.remoteCommand} list --json`], undefined, deps.discoveryTimeoutMs ?? DISCOVERY_TIMEOUT_MS);
  let listed: unknown;
  try {
    listed = JSON.parse(result.stdout);
  } catch {
    listed = undefined;
  }
  if (result.code === 0 && isRecord(listed) && listed.ok === true && Array.isArray(listed.sessions)) {
    return listed.sessions.flatMap((row: unknown): RemoteAgent[] => {
      // The listing CLI registers itself; CLI bridges are not Pi sessions.
      if (!isRecord(row) || typeof row.id !== "string" || row.model === "pi-intercom-cli") return [];
      return [{
        name: typeof row.name === "string" && row.name && row.name !== "(unnamed)" ? row.name : row.id,
        sessionId: row.id,
        ...(typeof row.tab === "string" && row.tab ? { tab: row.tab } : {}),
        ...(typeof row.cwd === "string" ? { cwd: row.cwd } : {}),
        ...(typeof row.status === "string" && row.status !== "?" ? { status: row.status } : {}),
      }];
    });
  }
  if (isRecord(listed) && listed.ok === false && typeof listed.error === "string") {
    throw new Error(`\`${deps.remoteCommand} list\` on "${host}" failed: ${listed.error.replace(/\s+/g, " ").trim()}`);
  }
  const detail = result.timedOut ? "timed out" : result.stderr.trim() || `exit ${result.code}`;
  throw new Error(
    `Could not list intercom sessions on "${host}" over SSH: ${detail.replace(/\.$/, "")}. Check that \`ssh ${host}\` connects without a password or host-key prompt`
      + ` and that \`${deps.remoteCommand} list\` runs there (set crossMachine.remoteCommand to an absolute path if SSH's PATH lacks it).`,
  );
}

function candidates(sessions: RemoteSession[]): string {
  if (sessions.length === 0) return "No intercom sessions are connected there.";
  const rows = sessions.slice(0, 8).map((session) => `"${session.address}" (${session.status ?? "unknown"}, cwd "${session.cwd ?? "unknown"}", full ID "${session.sessionId}")`);
  return `Candidates: ${rows.join("; ")}${sessions.length > 8 ? "; … run list-remote for more" : ""}.`;
}

/** Matches the full session ID, then a name, then the tab of an unnamed session, then the ID in a listed "label (id)". */
function findAgent(agents: RemoteSession[], explicit: ReturnType<typeof parseCrossMachineTarget>, exactSessionId = false): RemoteSession {
  const target = explicit.agentTarget;
  const wanted = target.toLowerCase();
  const labelId = idFromLabel(target);
  const attempts: Array<(agent: RemoteSession) => boolean> = [(agent) => agent.sessionId === target];
  if (!exactSessionId) {
    attempts.push((agent) => agent.name.toLowerCase() === wanted, (agent) => agent.tab?.toLowerCase() === wanted);
    if (labelId) attempts.push((agent) => agent.sessionId!.startsWith(labelId));
  }
  const matches = attempts.map((matchesTarget) => agents.filter(matchesTarget)).find((found) => found.length > 0) ?? [];
  if (matches.length === 1) return matches[0]!;
  throw new Error(matches.length > 1
    ? `Multiple Pi sessions on "${explicit.machineLabel}" match "${target}"; target is ambiguous. ${candidates(matches)}`
    : `No live Pi session on "${explicit.machineLabel}" exactly matches "${target}". ${candidates(agents)}`);
}

/** Saved Herdr machines, or none when Herdr is not installed. */
export async function listKnownMachines(deps: DiscoveryDeps): Promise<SavedMachine[]> {
  return listSavedMachines(deps).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
}

/** Picks the machine a `name@<label>` send goes to: an enabled saved Herdr machine, else the label as an SSH host. */
async function resolveRemoteMachine(label: string, deps: DiscoveryDeps): Promise<SavedMachine> {
  const saved = (await listKnownMachines(deps)).filter((machine) => machine.label.toLowerCase() === label.toLowerCase());
  const selected = saved.filter((machine) => machine.enabled);
  if (selected.length > 1) {
    throw new Error(`Saved Herdr machine label "${label}" is ambiguous; expected exactly one enabled machine.`);
  }
  if (selected.length === 1) return selected[0]!;
  if (saved.length > 0) {
    throw new Error(`Saved Herdr machine "${label}" is disabled; enable it in Herdr to send there.`);
  }
  if (!SSH_HOST.test(label)) {
    throw new Error(`"${label}" is not a saved Herdr machine or a plain SSH host name (letters, digits, ".", "_", "-").`);
  }
  return { label, target: label, enabled: true };
}

/** The intercom sessions a `name@<label>` send can reach, from that machine's roster over SSH. */
export async function listRemoteSessions(
  label: string,
  deps: DiscoveryDeps & { remoteCommand: string },
): Promise<RemoteSessionList> {
  const machine = await resolveRemoteMachine(label, deps);
  const agents = await listSshAgents(machine.target, deps);
  const labels = remoteLabels(agents.map((agent) => ({ id: agent.sessionId!, name: agent.name, tab: agent.tab })));
  return { machine, sessions: agents.map((agent) => ({ ...agent, address: `${labels.get(agent.sessionId!)}@${machine.label}` })) };
}

/**
 * Only the machine's intercom roster decides, never `herdr agent list`: a Herdr agent's name can belong
 * to a different session than the one list-remote shows under it.
 */
export async function discoverRemoteAgent(
  target: string,
  deps: DiscoveryDeps & { remoteCommand: string },
): Promise<DiscoveredRemoteAgent> {
  const explicit = parseCrossMachineTarget(target);
  const { machine, sessions } = await listRemoteSessions(explicit.machineLabel, deps);
  return { machine, agent: findAgent(sessions, explicit, deps.exactSessionId) };
}
